import crypto from 'node:crypto';
import { encryptJsonE2E3, parseE2E3 } from './crypto-e2e.js';
import { canonicalBase64, CIRCLE_RE, ensure, inspectWrapKdf, openGcm, parsePrivateJson, sha256Hex } from './crypto-kdf.js';
import { useAndWipe } from './crypto-kdf.js';
import { CryptoError, ValidationError } from './errors.js';
export const [LOCAL_STORE_FORMAT, LOCAL_RECOVERY_SCHEMA, LOCAL_RECOVERY_VERSION] = [
  'octra-local-workspace/1',
  'octra-local-recovery',
  1
];
export const [LOCAL_WORKSPACE_RE, HANDLE_RE] = [/^local:[0-9a-f]{32}$/, /^[a-z0-9_-]{2,32}$/i];
export const [MAX_LOCAL_STORE_BYTES, MAX_LOCAL_CONTEXT_BODY_BYTES] = [64 * 1024 * 1024, 2 * 1024 * 1024];
const CAPS = { contextMeta: 24576, handoff: 16384, handoffResult: 16384, handoffNote: 8192 };
export const LOCAL_CAPS = Object.freeze({ ...CAPS, secretMeta: 2048, secretValue: 16384, profile: 2048 });
const HEX32_RE = /^[0-9a-f]{32}$/;
const OUTER_KEYS = new Set('format workspace_id kdf_salt vault_salt key_epoch write_seq pw_wrap vault_v2 ciphertext'.split(' '));
const SECRET_KEY_RE =
  /^(?:password|passphrase|priv|privb64|private_?key|seed|mnemonic|seed_?phrase|secret_?key|slot_?key|enc_?key_?b64|owner_?token)$/i;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const DUMMY_KEY = Buffer.alloc(32, 0x42);
export const isLocalWorkspaceId = id => typeof id === 'string' && LOCAL_WORKSPACE_RE.test(id);
export const generateLocalWorkspaceId = () => 'local:' + crypto.randomBytes(16).toString('hex');
export function localKdfScope(workspaceId) {
  ensure(isLocalWorkspaceId(workspaceId), 'invalid local workspace ID');
  return 'local-' + workspaceId.slice(6);
}
export function validateWorkspaceName(name) {
  const clean = String(name ?? '').trim();
  ensure(clean.length >= 1 && clean.length <= 64, 'workspace name must be 1..64 characters');
  for (let i = 0; i < clean.length; i++)
    ensure(clean.charCodeAt(i) >= 0x20 && clean.charCodeAt(i) !== 0x7f, 'workspace name cannot contain control characters');
  return clean;
}
export function validateHandle(handle) {
  const clean = String(handle ?? '').trim();
  ensure(HANDLE_RE.test(clean), 'handle must be 2..32 letters, numbers, underscores, or hyphens');
  return clean;
}
export function decodeStrictUtf8(bytes, label = 'UTF-8 data') {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch (err) {
    throw new CryptoError(`invalid UTF-8 in ${label}`, { cause: err });
  }
}
export function deriveLocalSecretKey(seed32, vaultSaltHex, workspaceId, keyEpoch, purpose) {
  ensure(Buffer.isBuffer(seed32) && seed32.length === 32, 'seed must be 32 bytes', CryptoError);
  ensure(typeof vaultSaltHex === 'string' && HEX32_RE.test(vaultSaltHex), 'invalid vault_salt', CryptoError);
  ensure(isLocalWorkspaceId(workspaceId), 'invalid local workspace ID', CryptoError);
  ensure(Number.isSafeInteger(keyEpoch) && keyEpoch >= 1, 'invalid local key_epoch', CryptoError);
  ensure(purpose === 'owner-value' || purpose === 'agent-value', 'invalid local secret purpose', CryptoError);
  const info = Buffer.from(JSON.stringify(['octra:local-secret-key:v1', workspaceId, keyEpoch, purpose]), 'utf8');
  return Buffer.from(crypto.hkdfSync('sha256', seed32, Buffer.from(vaultSaltHex, 'hex'), info, 32));
}
export const localSecretAad = (workspaceId, keyEpoch, sid, rev, kind, policy, name) =>
  JSON.stringify(['octra:local-secret:v1', workspaceId, keyEpoch, sid, rev, kind, policy, name]);
export const localSecretPurpose = policy => (policy === 'agent-readable' ? 'agent-value' : 'owner-value');
export function sealLocalSecretValue(seed32, vaultSaltHex, workspaceId, keyEpoch, meta, content) {
  const aad = localSecretAad(workspaceId, keyEpoch, meta.sid, meta.rev, meta.kind, meta.policy, meta.name);
  const key = deriveLocalSecretKey(seed32, vaultSaltHex, workspaceId, keyEpoch, localSecretPurpose(meta.policy));
  return useAndWipe(key, k => encryptJsonE2E3(k, keyEpoch, content, aad));
}
export function openLocalSecretValue(seed32, vaultSaltHex, workspaceId, keyEpoch, meta, encValue) {
  const parsed = parseE2E3(encValue);
  ensure(parsed && parsed.epoch === keyEpoch, 'local secret epoch mismatch', CryptoError);
  const raw = canonicalBase64(parsed.b64);
  ensure(raw && raw.length >= 28, 'corrupt local secret ciphertext', CryptoError);
  const aad = Buffer.from(localSecretAad(workspaceId, keyEpoch, meta.sid, meta.rev, meta.kind, meta.policy, meta.name), 'utf8');
  const key = deriveLocalSecretKey(seed32, vaultSaltHex, workspaceId, keyEpoch, localSecretPurpose(meta.policy));
  return useAndWipe(key, k =>
    useAndWipe(openGcm(k, raw.subarray(0, 12), raw.subarray(12), aad), buf =>
      parsePrivateJson(decodeStrictUtf8(buf, 'local secret'), 'corrupt local secret JSON')
    )
  );
}
export function outerStoreAad(h) {
  const a = { format: h.format, workspace_id: h.workspace_id, kdf_salt: h.kdf_salt, vault_salt: h.vault_salt };
  const b = { key_epoch: h.key_epoch, write_seq: h.write_seq, pw_wrap_sha256: sha256Hex(h.pw_wrap) };
  return 'octra:local:store:v1:' + sha256Hex(JSON.stringify({ ...a, ...b, vault_v2_sha256: sha256Hex(h.vault_v2) }));
}
export function parseOuterEnvelope(input) {
  let obj = input;
  if (Buffer.isBuffer(input) || input instanceof Uint8Array)
    obj = parsePrivateJson(decodeStrictUtf8(input, 'local store file'), 'local store is not valid JSON');
  else if (typeof input === 'string') obj = parsePrivateJson(input, 'local store is not valid JSON');
  ensure(obj && typeof obj === 'object' && !Array.isArray(obj), 'local store must be a JSON object', CryptoError);
  for (const k of Object.keys(obj)) ensure(OUTER_KEYS.has(k), `unexpected local store header key: ${k}`, CryptoError);
  ensure(obj.format === LOCAL_STORE_FORMAT, 'unsupported local store format', CryptoError);
  ensure(isLocalWorkspaceId(obj.workspace_id), 'invalid local workspace_id in store', CryptoError);
  ensure(typeof obj.kdf_salt === 'string' && HEX32_RE.test(obj.kdf_salt), 'invalid kdf_salt in store', CryptoError);
  ensure(typeof obj.vault_salt === 'string' && HEX32_RE.test(obj.vault_salt), 'invalid vault_salt in store', CryptoError);
  ensure(Number.isSafeInteger(obj.key_epoch) && obj.key_epoch >= 1, 'invalid key_epoch in store', CryptoError);
  ensure(Number.isSafeInteger(obj.write_seq) && obj.write_seq >= 1, 'invalid write_seq in store', CryptoError);
  const okPw = typeof obj.pw_wrap === 'string' && obj.pw_wrap.startsWith('PW1:') && inspectWrapKdf(obj.pw_wrap) !== 'unknown';
  const okV2 = typeof obj.vault_v2 === 'string' && obj.vault_v2.startsWith('V2:') && inspectWrapKdf(obj.vault_v2) !== 'unknown';
  ensure(okPw, 'invalid pw_wrap in local store', CryptoError);
  ensure(okV2, 'invalid vault_v2 in local store', CryptoError);
  const ct = parseE2E3(obj.ciphertext);
  ensure(ct && ct.epoch === obj.key_epoch, 'local store ciphertext epoch mismatch', CryptoError);
  const { format, workspace_id, kdf_salt, vault_salt, key_epoch, write_seq, pw_wrap, vault_v2, ciphertext } = obj;
  return { format, workspace_id, kdf_salt, vault_salt, key_epoch, write_seq, pw_wrap, vault_v2, ciphertext };
}
export function sealStoreEnvelope(header, encKey, state) {
  ensure(state.workspace_id === header.workspace_id, 'inner workspace_id mismatch', CryptoError);
  ensure(state.key_epoch === header.key_epoch, 'inner key_epoch mismatch', CryptoError);
  ensure(state.write_seq === header.write_seq, 'inner write_seq mismatch', CryptoError);
  const ciphertext = encryptJsonE2E3(encKey, header.key_epoch, state, outerStoreAad(header));
  return parseOuterEnvelope({ ...header, format: LOCAL_STORE_FORMAT, ciphertext });
}
export function openStoreEnvelope(input, encKey) {
  const env = parseOuterEnvelope(input);
  const raw = canonicalBase64(parseE2E3(env.ciphertext).b64);
  ensure(raw && raw.length >= 28, 'corrupt local store ciphertext', CryptoError);
  const plain = openGcm(encKey, raw.subarray(0, 12), raw.subarray(12), Buffer.from(outerStoreAad(env), 'utf8'));
  const state = useAndWipe(plain, buf => parsePrivateJson(decodeStrictUtf8(buf, 'local store'), 'corrupt local store JSON'));
  ensure(state && typeof state === 'object' && !Array.isArray(state), 'corrupt local store payload', CryptoError);
  ensure(state.workspace_id === env.workspace_id, 'local store inner workspace_id mismatch', CryptoError);
  ensure(state.key_epoch === env.key_epoch, 'local store inner key_epoch mismatch', CryptoError);
  ensure(state.write_seq === env.write_seq, 'local store inner write_seq mismatch', CryptoError);
  return { envelope: env, state };
}
export function createEmptyLocalState({ workspaceId, workspaceName, handle, owner, network = 'mainnet', agents = [] }) {
  const [now, cleanHandle] = [new Date().toISOString(), validateHandle(handle)];
  const metaA = { name: validateWorkspaceName(workspaceName), description: '', handle: cleanHandle, owner, network };
  const meta = { ...metaA, created_at: now, updated_at: now, migrated_circle_id: '' };
  const profile = { label: cleanHandle, agents: [...agents], updated_at: now };
  const seqs = { next_cid: 1, next_hid: 1, next_sid: 1, contexts: [], handoffs: [], secrets: [] };
  return { workspace_id: workspaceId, key_epoch: 1, write_seq: 1, meta, profile, ...seqs };
}
export const sealedLengthOf = (obj, epoch = 1) => encryptJsonE2E3(DUMMY_KEY, epoch, obj, 'size-check').length;
export function assertSealedSize(obj, maxBytes, label, epoch = 1) {
  const len = sealedLengthOf(obj, epoch);
  ensure(len <= maxBytes, `${label} is too large (${len} of ${maxBytes} bytes)`, ValidationError);
  return len;
}
function hasForbiddenSecretKey(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return false;
  if (Array.isArray(obj)) return obj.some(v => hasForbiddenSecretKey(v, depth + 1));
  return Object.entries(obj).some(
    ([k, v]) => SECRET_KEY_RE.test(k) || (v && typeof v === 'object' && hasForbiddenSecretKey(v, depth + 1))
  );
}
export function buildLocalRecoveryRecord({ workspaceName, handle, owner, network = 'mainnet', store }) {
  const env = parseOuterEnvelope(store);
  ensure(CIRCLE_RE.test(owner || ''), 'valid owner address required for local recovery');
  const net = network === 'devnet' ? 'devnet' : 'mainnet';
  const head = { schema: LOCAL_RECOVERY_SCHEMA, version: LOCAL_RECOVERY_VERSION, workspace_mode: 'local' };
  const name = validateWorkspaceName(workspaceName || handle || 'local workspace');
  const meta = { workspace_id: env.workspace_id, workspace_name: name, handle: validateHandle(handle || 'owner'), owner };
  return { ...head, ...meta, network: net, exported_at: new Date().toISOString(), store: env };
}
export function parseLocalRecoveryRecord(rawInput) {
  let obj =
    Buffer.isBuffer(rawInput) || rawInput instanceof Uint8Array ? decodeStrictUtf8(rawInput, 'local recovery file') : rawInput;
  if (typeof obj === 'string') obj = parsePrivateJson(obj, 'local recovery file is not valid JSON');
  ensure(obj && typeof obj === 'object' && !Array.isArray(obj), 'local recovery file must be a JSON object');
  ensure(obj.schema === LOCAL_RECOVERY_SCHEMA, 'unexpected local recovery schema');
  ensure(Number(obj.version) === LOCAL_RECOVERY_VERSION, 'unsupported local recovery version');
  ensure(obj.workspace_mode === 'local', 'local recovery file must have workspace_mode "local"');
  ensure(!hasForbiddenSecretKey(obj), 'local recovery file contains plaintext secrets');
  const store = parseOuterEnvelope(obj.store);
  ensure(obj.workspace_id === store.workspace_id, 'local recovery workspace_id mismatch');
  ensure(CIRCLE_RE.test(obj.owner || ''), 'local recovery file has an invalid owner address');
  const network = String(obj.network || 'mainnet').toLowerCase();
  ensure(network === 'devnet' || network === 'mainnet', 'unsupported recovery network (expected devnet or mainnet)');
  const head = { schema: LOCAL_RECOVERY_SCHEMA, version: LOCAL_RECOVERY_VERSION, workspace_mode: 'local' };
  const name = validateWorkspaceName(obj.workspace_name || obj.handle || 'local workspace');
  const meta = { workspace_id: store.workspace_id, workspace_name: name, handle: validateHandle(obj.handle || 'owner') };
  return { ...head, ...meta, owner: obj.owner, network, exported_at: String(obj.exported_at || ''), store };
}
