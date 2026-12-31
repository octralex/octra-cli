import fs from 'node:fs';
import { canonicalAgent, isLocalOnlyContext, LOCAL_ONLY_TAG } from './agent-names.mjs';
import {
  CIRCLE_RE,
  computeSecretTag,
  computeSlotTag,
  createVaultV2,
  decryptE2E3,
  decryptJsonE2E3,
  deriveP256FromSeed,
  derivePasswordKek,
  deriveSecretSubkey,
  encryptE2E3,
  encryptJsonE2E3,
  generateEpochBundle,
  normalizeSlotName,
  ownerVaultKey,
  parseE2E3,
  openVaultV2,
  randomSaltHex,
  recordAad,
  sha256Hex,
  unwrapEpochForMember,
  unwrapEpochWithPassword,
  wrapEpochForMember,
  wrapEpochWithPassword
} from './crypto.mjs';
import { parseOctRaw, resolveNetwork } from './networks.mjs';
import { AGENTS_PLAYBOOK_SLOT } from './playbook.mjs';
import { buildModelPromptParams, runResourceCompute, validateComputeSpec } from './compute.mjs';
import { fetchOctraEncryptedBalance, scanOctraStealthOutputs } from './octra-privacy.mjs';
import { normalizePrivacyClass, resolvePrivacyForNetwork, Rpc, Signer } from './rpc.mjs';
import {
  executeReadOnlyChainCall,
  fetchExternalBalance,
  fetchExternalTokens,
  fetchExternalTxHistory,
  generateExternalWallet,
  importExternalWallet,
  isEnsName,
  isPrimaryWalletAlias,
  isSnsName,
  normalizeChain,
  prepareChainTxProposal,
  resolveEnsName,
  resolveSnsName,
  signAndBroadcastChainTx,
  signExternalMessage,
  validateRecipientSyntax
} from './wallets.mjs';

const INLINE_CTX_LIMIT = 14000;
const MAX_INLINE_CIPHERTEXT = 24000;
const BLOB_CHUNK_UTF8_BYTES = 32768;
const STATUS_NAMES = ['open', 'claimed', 'done', 'cancelled'];
const PRIORITY_NAMES = ['low', 'normal', 'high', 'urgent'];
const SECRET_KINDS = ['secret', 'env', 'wallet', 'ssh_key'];
const SECRET_POLICIES = ['owner-only', 'env-only', 'agent-readable'];
export { isLocalOnlyContext, LOCAL_ONLY_TAG };
export const CHAT_SESSION_SLOT = 'chat/session';
export const CHAT_SYNC_PREFIX = 'chat/sync/';
export const INLINE_CONTEXT_BODY_LIMIT = INLINE_CTX_LIMIT;
export const MAX_INLINE_CONTEXT_CIPHERTEXT = MAX_INLINE_CIPHERTEXT;
export const CONTEXT_BLOB_CHUNK_BYTES = BLOB_CHUNK_UTF8_BYTES;

export function isChatSyncSlot(slot) {
  const s = String(slot || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '');
  return s === 'chat/sync' || s.startsWith(CHAT_SYNC_PREFIX);
}

export function isReservedSystemSlot(slot) {
  if (slot === undefined || slot === null || slot === '') return false;
  const s = normalizeSlotName(slot);
  return isChatSyncSlot(s) || s === CHAT_SESSION_SLOT || s === AGENTS_PLAYBOOK_SLOT ||
    s === 'routines/schedule' || s === 'memory/charter' || s === 'records/git' || s.startsWith('records/git/') ||
    s === 'records/handoffs' || s.startsWith('records/handoffs/') ||
    s === 'records/history' || s.startsWith('records/history/') ||
    s === 'docs/manifest' || s.startsWith('docs/pages/');
}

export function isHiddenAgentReadSlot(slot) {
  if (slot === undefined || slot === null || slot === '') return false;
  const s = normalizeSlotName(slot);
  return isChatSyncSlot(s) || s === CHAT_SESSION_SLOT || s === 'records/git' || s.startsWith('records/git/') ||
    s === 'records/history' || s.startsWith('records/history/');
}

export function isLocalOnlyHandoff(h) {
  if (!h || h.locked) return false;
  if (h.private === true) return true;
  if (String(h.to_agent || '').toLowerCase() === 'local') return true;
  if (Array.isArray(h.tags) && h.tags.some((t) => String(t || '').toLowerCase() === LOCAL_ONLY_TAG)) return true;
  return false;
}

export function splitUtf8ByByteBudget(text, maxBytes = BLOB_CHUNK_UTF8_BYTES) {
  const s = String(text ?? '');
  const chunks = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : (cp <= 0x7ff ? 2 : (cp <= 0xffff ? 3 : 4));
    if (bytes + cpBytes > maxBytes && i > start) {
      chunks.push(s.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += cpBytes;
    i += step;
  }
  if (start < s.length || chunks.length === 0) {
    chunks.push(s.slice(start));
  }
  return chunks;
}

export function parseSecretKind(val) {
  if (val === undefined || val === null || val === '' || val === 'all') return -1;
  const n = Number(val);
  if (Number.isInteger(n) && n >= -1 && n <= 3) return n;
  const idx = SECRET_KINDS.indexOf(String(val).toLowerCase());
  if (idx >= 0) return idx;
  throw new Error(`unknown secret kind "${val}" (expected ${SECRET_KINDS.join(', ')})`);
}

export function parseSecretPolicy(val) {
  if (val === undefined || val === null || val === '') return 0;
  const n = Number(val);
  if (Number.isInteger(n) && n >= 0 && n <= 2) return n;
  const idx = SECRET_POLICIES.indexOf(String(val).toLowerCase());
  if (idx >= 0) return idx;
  throw new Error(`unknown secret policy "${val}" (expected ${SECRET_POLICIES.join(', ')})`);
}

export function parseStatusName(val) {
  if (val === undefined || val === null || val === '' || val === 'all') return -1;
  const n = Number(val);
  if (Number.isInteger(n) && n >= -1 && n <= 3) return n;
  const idx = STATUS_NAMES.indexOf(String(val).toLowerCase());
  if (idx >= 0) return idx;
  throw new Error(`unknown handoff status: ${val}`);
}

export function parsePriorityName(val) {
  if (val === undefined || val === null || val === '') return 1;
  const n = Number(val);
  if (Number.isInteger(n) && n >= 0 && n <= 3) return n;
  const idx = PRIORITY_NAMES.indexOf(String(val).toLowerCase());
  if (idx >= 0) return idx;
  throw new Error(`unknown priority: ${val}`);
}

function receiptRet(res, eventName) {
  if (res.receipt_return !== undefined && res.receipt_return !== null && res.receipt_return !== '') {
    return res.receipt_return;
  }
  const ev = Array.isArray(res.receipt_events)
    ? res.receipt_events.find((e) => e?.event === eventName)
    : null;
  return ev?.values?.[0] ?? '';
}

export const EXPECTED_WASM_VERSION = 'octracloud-wasm/1.3';

const parseWasmVersion = (v) => /^octracloud-wasm\/(\d+)\.(\d+)$/.exec(String(v || '').trim());

export function isOutdatedCircleVersion(version) {
  const have = parseWasmVersion(version);
  const want = parseWasmVersion(EXPECTED_WASM_VERSION);
  return Boolean(have && want) && (Number(have[1]) - Number(want[1]) || Number(have[2]) - Number(want[2])) < 0;
}

function assertOk(res, label) {
  if (!res?.ok) {
    const relayHint = Number(res?.error?.code) === 110 && /validator relay unavailable/i.test(String(res?.error?.data || ''))
      ? ' (public RPC validator relay temporarily unavailable, retry in a moment)'
      : '';
    throw new Error(`${label} failed: ${res?.receipt_error || res?.tx_error || JSON.stringify(res?.error || res)}${relayHint}`);
  }
  return res;
}

async function retryRead(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i + 1 < attempts) await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
  throw lastErr;
}

export class AgentCloudClient {
  constructor({ rpcUrl, network = '', circleId, signer, keyEpoch, keysByEpoch, slotKey, password = null, handle = '', ownerAddress = '', privacyClass = '', circleModes = null, privacyError = '' }) {
    this.rpcUrl = rpcUrl;
    this.ownerAddress = ownerAddress;
    this.rpc = new Rpc(rpcUrl, network);
    this.network = this.rpc.network;
    this.circleId = circleId;
    this.signer = signer ? new Signer(this.rpc, {
      address: signer.address,
      public_key: signer.pubB64 || signer.public_key,
      private_key: signer.privB64 || signer.private_key
    }) : null;
    this.keyEpoch = Number(keyEpoch || 1);
    this.keysByEpoch = new Map();
    if (keysByEpoch instanceof Map) {
      for (const [k, v] of keysByEpoch.entries()) this.keysByEpoch.set(Number(k), Buffer.from(v));
    } else if (keysByEpoch && typeof keysByEpoch === 'object') {
      for (const [k, v] of Object.entries(keysByEpoch)) {
        this.keysByEpoch.set(Number(k), Buffer.isBuffer(v) ? Buffer.from(v) : Buffer.from(v, 'base64'));
      }
    }
    this.slotKey = slotKey ? (Buffer.isBuffer(slotKey) ? Buffer.from(slotKey) : Buffer.from(slotKey, 'base64')) : null;
    this.password = password;
    this.handle = handle || '';
    this.privacyClass = privacyClass ? normalizePrivacyClass(privacyClass) : '';
    this.circleModes = circleModes && typeof circleModes === 'object' ? { ...circleModes } : null;
    this.privacyError = privacyError ? String(privacyError) : '';
  }

  exportSessionState() {
    const epochs = {};
    for (const [k, v] of this.keysByEpoch.entries()) epochs[k] = v.toString('base64');
    return {
      rpcUrl: this.rpcUrl,
      network: this.network,
      circleId: this.circleId,
      ownerAddress: this.ownerAddress,
      wallet: this.signer ? {
        address: this.signer.address,
        public_key: this.signer.pubB64,
        private_key: this.signer.privB64
      } : null,
      keyEpoch: this.keyEpoch,
      keysByEpoch: epochs,
      slotKey: this.slotKey ? this.slotKey.toString('base64') : null,
      handle: this.handle,
      privacyClass: this.privacyClass || '',
      circleModes: this.circleModes || null,
      privacyError: this.privacyError || ''
    };
  }

  static fromSessionState(state) {
    return new AgentCloudClient({
      rpcUrl: state.rpcUrl,
      network: state.network,
      circleId: state.circleId,
      ownerAddress: state.ownerAddress || '',
      signer: state.wallet,
      keyEpoch: state.keyEpoch,
      keysByEpoch: state.keysByEpoch,
      slotKey: state.slotKey,
      handle: state.handle || '',
      privacyClass: state.privacyClass || '',
      circleModes: state.circleModes || null,
      privacyError: state.privacyError || ''
    });
  }

  static async deployNew({
    rpcUrl,
    network = '',
    wallet,
    wasmPath,
    password,
    privacyClass,
    name = 'Private Agent Cloud',
    description = 'Encrypted onchain context & handoff cloud',
    handle = 'owner',
    ownerLabel = 'owner',
    includeOwnerWrap = false,
    localVault = false,
    resumeState = null,
    onStep = null
  }) {
    if (!password || password.length < 12) throw new Error('workspace password must be at least 12 characters');
    const netId = resolveNetwork({ network, rpcUrl }).id;
    const cls = resolvePrivacyForNetwork(privacyClass, netId, { explicit: privacyClass !== undefined && privacyClass !== null && String(privacyClass).trim() !== '' });
    const rpc = new Rpc(rpcUrl, netId);
    const signer = new Signer(rpc, wallet);
    const stepHook = async (step, status, extra = {}) => {
      if (typeof onStep === 'function') await onStep({ step, status, ...extra });
    };

    const steps = resumeState?.steps || {};
    if (Object.values(steps).some(s => s?.status === 'submitted')) {
      throw new Error('check the existing setup receipt before resuming. no transaction sent.');
    }
    if (steps.deploy?.status === 'confirmed' && !CIRCLE_RE.test(resumeState?.circle_id || steps.deploy?.circle_id || '')) {
      throw new Error('confirmed deployment needs its circle ID. no transaction sent.');
    }
    let circleId = resumeState?.circle_id || steps.deploy?.circle_id || '';
    let deployTx = steps.deploy?.tx_hash || '';
    if (steps.deploy?.status === 'confirmed' && CIRCLE_RE.test(circleId)) {
      if (cls !== 'public') rpc._authCircles.add(circleId);
    } else {
      await stepHook('deploy', 'starting');
      const dep = await signer.deployWasmCircle(wasmPath, {
        privacyClass: cls,
        onSubmitted: info => stepHook('deploy', 'submitted', { tx_hash: info.tx_hash, circle_id: info.circle_id })
      });
      assertOk(dep, 'deploy_circle');
      circleId = dep.circle_id;
      deployTx = dep.tx_hash;
      await stepHook('deploy', 'confirmed', { tx_hash: deployTx, circle_id: circleId });
    }

    const p256 = includeOwnerWrap ? await deriveP256FromSeed(signer.privB64) : null;
    const p256Pub = p256 ? p256.pubB64 : '';
    let initTx = steps.init?.tx_hash || '';
    let wrapTx = steps.member_keys?.tx_hash || '';
    let vaultTx = steps.vault?.tx_hash || '';
    let bundle = null;
    let salt = '';

    if (steps.init?.status !== 'confirmed') {
      await stepHook('init', 'starting', { circle_id: circleId });
      salt = randomSaltHex(16);
      bundle = generateEpochBundle();
      const kek = derivePasswordKek(password, circleId, salt);
      let pwWrap;
      try {
        pwWrap = wrapEpochWithPassword(bundle.raw, password, circleId, salt, 1, kek);
      } finally { kek.fill(0); }
      const encMeta = encryptJsonE2E3(
        bundle.encKey,
        1,
        { name, description, created_at: new Date().toISOString() },
        recordAad(circleId, 1, 'meta')
      );
      const encProfile = encryptJsonE2E3(
        bundle.encKey,
        1,
        { label: ownerLabel, agents: ['claude', 'codex', 'kimi', 'agy'], updated_at: new Date().toISOString() },
        recordAad(circleId, 1, 'profile', signer.address)
      );
      const initRes = assertOk(
        await signer.circleCall(
          circleId,
          'init',
          [encMeta, salt, pwWrap, '', 1, p256Pub, encProfile],
          10000,
          false,
          info => stepHook('init', 'submitted', { tx_hash: info.tx_hash, circle_id: circleId })
        ),
        'init'
      );
      initTx = initRes.tx_hash;
      await stepHook('init', 'confirmed', { tx_hash: initTx, circle_id: circleId });
    } else {
      const ek = await rpc.viewJson(circleId, 'get_epoch_keys', [signer.address], signer);
      const meta = await rpc.viewJson(circleId, 'get_meta', [], signer);
      salt = ek.salt || meta.salt;
      const pwItem = Array.isArray(ek.pw_wraps) ? ek.pw_wraps.find(x => Number(x.epoch) === 1) || ek.pw_wraps[0] : null;
      if (!pwItem) throw new Error('resumed circle is initialized but missing password key wrap');
      const kekCache = new Map();
      try {
        bundle = unwrapEpochWithPassword(pwItem.wrap, password, circleId, salt, Number(pwItem.epoch || 1), kekCache);
      } finally {
        for (const k of kekCache.values()) k.fill(0);
      }
    }

    if (includeOwnerWrap && steps.member_keys?.status !== 'confirmed') {
      await stepHook('member_keys', 'starting', { circle_id: circleId });
      const ownerWrap = await wrapEpochForMember(bundle.raw, p256.pubB64, circleId, 1, signer.address, signer);
      const wrapRes = assertOk(
        await signer.circleCall(
          circleId,
          'set_member_keys',
          [1, `${signer.address} ${ownerWrap}`],
          10000,
          false,
          info => stepHook('member_keys', 'submitted', { tx_hash: info.tx_hash, circle_id: circleId })
        ),
        'set_member_keys'
      );
      wrapTx = wrapRes.tx_hash;
      await stepHook('member_keys', 'confirmed', { tx_hash: wrapTx, circle_id: circleId });
    } else if (!includeOwnerWrap) {
      await stepHook('member_keys', 'skipped', { circle_id: circleId });
    }

    const vaultV2 = createVaultV2(wallet, password);
    if (!localVault && steps.vault?.status !== 'confirmed') {
      await stepHook('vault', 'starting', { circle_id: circleId });
      const vaultRes = assertOk(
        await signer.circleCall(
          circleId,
          'register_vault',
          [handle, vaultV2],
          10000,
          false,
          info => stepHook('vault', 'submitted', { tx_hash: info.tx_hash, circle_id: circleId })
        ),
        'register_vault'
      );
      vaultTx = vaultRes.tx_hash;
      await stepHook('vault', 'confirmed', { tx_hash: vaultTx, circle_id: circleId });
    } else if (localVault) {
      await stepHook('vault', 'skipped', { circle_id: circleId });
    }

    const keysByEpoch = new Map([[1, bundle.encKey]]);
    const client = new AgentCloudClient({
      rpcUrl, network: netId,
      circleId,
      signer,
      keyEpoch: 1,
      keysByEpoch,
      slotKey: bundle.slotKey,
      password,
      handle,
      privacyClass: cls,
      circleModes: {
        privacy_class: cls,
        browser_mode: cls === 'public' ? 'gateway_allowed' : 'native_sealed',
        resource_mode: cls === 'public' ? 'public_resources' : 'sealed_read'
      }
    });
    if (cls !== 'public') client.rpc._authCircles.add(circleId);
    return {
      client,
      circle_id: circleId,
      privacy_class: cls,
      pq_mode: includeOwnerWrap ? 'hybrid-ecdh' : 'symmetric-only',
      local_vault: Boolean(localVault),
      vault_v2: vaultV2,
      owner: signer.address,
      handle,
      txs: {
        deploy: deployTx,
        init: initTx,
        member_key: wrapTx,
        vault: vaultTx
      }
    };
  }

  static async unlock({ rpcUrl, network = '', circleId, password = '', wallet = null, vaultV2 = '', handle = '', ownerAddress = '' }) {
    if (!CIRCLE_RE.test(circleId || '')) throw new Error('valid circleId required');
    const rpc = new Rpc(rpcUrl, network);

    let resolvedWallet = wallet;
    let resolvedHandle = handle;
    let resolvedVaultV2 = vaultV2 || '';
    if (!resolvedWallet && resolvedVaultV2) {
      if (!password) throw new Error('password required to unlock encrypted vault');
      resolvedWallet = openVaultV2(resolvedVaultV2, password);
    }

    const preSigner = resolvedWallet ? new Signer(rpc, resolvedWallet) : null;
    const shards = await rpc.walkShards(circleId, 64, preSigner);
    if (!shards.length) throw new Error('circle not found');
    for (let i = 1; i < shards.length; i++) {
      const prev = shards[i - 1], child = shards[i];
      if (!prev.meta?.archived || prev.meta.next_circle !== child.circle ||
          child.meta?.prev_circle !== prev.circle || child.meta.owner !== prev.meta.owner ||
          Number(child.meta.shard_index) !== Number(prev.meta.shard_index) + 1) {
        throw new Error('inconsistent circle history. check the original workspace address.');
      }
    }
    const tip = shards[shards.length - 1];
    if (tip.meta?.next_circle) throw new Error('incomplete circle chain. refusing to open a stale workspace.');
    const activeCircle = tip.circle;
    const meta = tip.meta;
    if (!meta?.initialized) throw new Error('circle is not initialized');

    if (!resolvedWallet) {
      if (!password) throw new Error('password required to unlock onchain vault');
      const query = handle || meta.owner;
      const v = await rpc.viewJson(activeCircle, 'get_vault', [query]);
      if (!v?.exists || !v?.vault) {
        throw new Error(`no onchain vault registered for ${query}`);
      }
      resolvedWallet = openVaultV2(v.vault, password);
      resolvedHandle = v.handle || handle;
      resolvedVaultV2 = v.vault;
    }

    const signer = preSigner || new Signer(rpc, resolvedWallet);
    const trustedOwner = ownerAddress || signer.address;
    if (trustedOwner !== meta.owner) throw new Error('Circle owner mismatch. members must supply the verified owner address with --owner');
    const ek = await AgentCloudClient._fetchAllEpochKeys(rpc, activeCircle, signer.address, signer);
    const keysByEpoch = new Map();
    let slotKey = null;

    if (password && Array.isArray(ek.pw_wraps) && ek.pw_wraps.length > 0) {
      const kekCache = new Map();
      try {
        for (const item of ek.pw_wraps) {
          const b = unwrapEpochWithPassword(item.wrap, password, activeCircle, ek.salt || meta.salt, item.epoch, kekCache);
          keysByEpoch.set(Number(item.epoch), b.encKey);
          if (!slotKey) slotKey = b.slotKey;
        }
      } finally {
        for (const k of kekCache.values()) k.fill(0);
      }
    }

    const memberWrapErrors = [];
    if ((!keysByEpoch.size || !keysByEpoch.has(Number(ek.key_epoch))) && Array.isArray(ek.member_wraps) && ek.member_wraps.length > 0) {
      const p256 = await deriveP256FromSeed(signer.privB64);
      for (const item of ek.member_wraps) {
        try {
          if (keysByEpoch.has(Number(item.epoch))) continue;
          const b = await unwrapEpochForMember(item.wrap, p256.privKey, activeCircle, item.epoch, signer.address,
            { ownerAddress: trustedOwner, recipientPubB64: p256.pubB64, requireSigned: true });
          keysByEpoch.set(Number(item.epoch), b.encKey);
          if (!slotKey) slotKey = b.slotKey;
        } catch (err) {
          memberWrapErrors.push(`epoch ${item.epoch}: ${err?.message || err}`);
        }
      }
    }

    if (!keysByEpoch.has(Number(ek.key_epoch || meta.key_epoch || 1)) || !slotKey) {
      const detail = memberWrapErrors.length ? ` (${memberWrapErrors[0]})` : '';
      throw new Error(`unable to unlock the active workspace key. check the password or request a signed member envelope${detail}`);
    }

    let resolvedPrivacy = '';
    let resolvedModes = null;
    let privacyError = '';
    try {
      const info = await rpc.circleInfo(activeCircle, signer);
      if (info && typeof info === 'object' && info.privacy_class) {
        resolvedPrivacy = normalizePrivacyClass(info.privacy_class);
        resolvedModes = {
          privacy_class: resolvedPrivacy,
          ...(info.browser_mode ? { browser_mode: String(info.browser_mode).toLowerCase() } : {}),
          ...(info.resource_mode ? { resource_mode: String(info.resource_mode).toLowerCase() } : {})
        };
      }
    } catch (err) {
      privacyError = err?.message || String(err);
    }

    const unlocked = new AgentCloudClient({
      rpcUrl, network,
      circleId: activeCircle,
      signer,
      keyEpoch: Number(ek.key_epoch || meta.key_epoch || 1),
      keysByEpoch,
      slotKey,
      password: password || null,
      ownerAddress: trustedOwner,
      handle: resolvedHandle,
      privacyClass: resolvedPrivacy,
      circleModes: resolvedModes
    });
    if (privacyError) unlocked.privacyError = privacyError;
    if (rpc._authCircles.has(activeCircle)) unlocked.rpc._authCircles.add(activeCircle);
    return unlocked;
  }

  static async _fetchAllEpochKeys(rpc, circleId, address, signer) {
    const data = await rpc.viewJson(circleId, 'get_epoch_keys', [address], signer);
    const out = { ...data, pw_wraps: [...(data.pw_wraps || [])], member_wraps: [...(data.member_wraps || [])] };
    let cursor = Number(data.next_epoch || 0), last = 1;
    while (cursor) {
      if (!Number.isSafeInteger(cursor) || cursor <= last || cursor > 10000) throw new Error('invalid workspace epoch page');
      const page = await rpc.viewJson(circleId, 'get_epoch_keys', [address, cursor, 128], signer);
      if (page.key_epoch !== data.key_epoch || page.salt !== data.salt) throw new Error('workspace changed during key sync. try again');
      out.pw_wraps.push(...(page.pw_wraps || []));
      out.member_wraps.push(...(page.member_wraps || []));
      last = cursor;
      cursor = Number(page.next_epoch || 0);
    }
    return out;
  }

  _requireActiveKey() {
    const key = this.keysByEpoch.get(this.keyEpoch);
    if (!key) throw new Error(`missing workspace key for current epoch ${this.keyEpoch}`);
    return key;
  }

  async syncKeys(password = this.password, { allowUnsignedLegacy = false, epochKey = null } = {}) {
    const ek = await AgentCloudClient._fetchAllEpochKeys(this.rpc, this.circleId, this.signer.address, this.signer);
    const current = Number(ek.key_epoch || this.keyEpoch);
    if (current < this.keyEpoch) {
      throw new Error(`workspace key epoch regressed (${current} < ${this.keyEpoch})`);
    }
    if (epochKey && !this.keysByEpoch.has(current)) {
      const epNum = Number(epochKey.epoch);
      const keyBuf = epochKey.key;
      if (!Number.isInteger(epNum) || epNum !== current || !Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
        throw new Error(`supplied epoch key does not match active onchain epoch ${current}`);
      }
      const meta = await this.rpc.viewJson(this.circleId, 'get_meta', [], this.signer);
      if (!meta?.enc_meta) throw new Error('cannot verify supplied epoch key without encrypted workspace metadata');
      try {
        decryptJsonE2E3(meta.enc_meta, new Map([[epNum, keyBuf]]), recordAad(this.circleId, epNum, 'meta'));
      } catch (err) {
        throw new Error('supplied epoch key does not match onchain workspace metadata', { cause: err });
      }
      this.keysByEpoch.set(epNum, Buffer.from(keyBuf));
    }
    if (password && Array.isArray(ek.pw_wraps)) {
      const kekCache = new Map();
      try {
        for (const item of ek.pw_wraps) {
          if (!this.keysByEpoch.has(Number(item.epoch))) {
            const b = unwrapEpochWithPassword(item.wrap, password, this.circleId, ek.salt, item.epoch, kekCache);
            this.keysByEpoch.set(Number(item.epoch), b.encKey);
            if (!this.slotKey) this.slotKey = b.slotKey;
          }
        }
      } finally {
        for (const k of kekCache.values()) k.fill(0);
      }
    }
    const memberWrapErrors = [];
    if (Array.isArray(ek.member_wraps)) {
      const p256 = await deriveP256FromSeed(this.signer.privB64);
      for (const item of ek.member_wraps) {
        if (!this.keysByEpoch.has(Number(item.epoch))) {
          try {
            const b = await unwrapEpochForMember(item.wrap, p256.privKey, this.circleId, item.epoch, this.signer.address,
              { ownerAddress: this.ownerAddress || this.signer.address, recipientPubB64: p256.pubB64, requireSigned: !allowUnsignedLegacy, allowUnsignedLegacy });
            this.keysByEpoch.set(Number(item.epoch), b.encKey);
            if (!this.slotKey) this.slotKey = b.slotKey;
          } catch (err) {
            memberWrapErrors.push(`epoch ${item.epoch}: ${err?.message || err}`);
          }
        }
      }
    }
    if (this.keysByEpoch.has(current)) this.keyEpoch = current;
    else if (this.keysByEpoch.size) {
      const detail = memberWrapErrors.length ? ` (${memberWrapErrors[0]})` : '';
      throw new Error(`could not verify current member keys. reopen with the owner password or request a signed envelope${detail}`);
    }
    return ek;
  }

  async *workspaceHistory() {
    let current = this;
    let circle = this.circleId;
    let meta = await retryRead(() => this.rpc.viewJson(circle, 'get_meta', [], this.signer));
    if (!meta?.initialized || meta.archived || meta.next_circle) throw new Error('circle changed. reopen the original workspace before reading history.');
    const seen = new Set();
    while (true) {
      const source = current;
      seen.add(circle);
      yield Object.freeze({
        circle, index: Number(meta.shard_index), archived: Boolean(meta.archived),
        previous: meta.prev_circle || '', next: meta.next_circle || '', bytes: Number(meta.kv_bytes),
        getContext: slot => source.getContext(slot),
        getHandoff: id => source.getHandoff(id, true, true),
        listHandoffs: opts => source.listHandoffs({ ...opts, strict: true }),
        listContexts: opts => source.listContexts({ ...opts, strict: true }),
        listHeaders: async () => (await source._collectContexts({ includeArchived: true, strict: true, metadataOnly: true })).items
      });
      const parent = meta.prev_circle;
      if (!parent) break;
      if (!CIRCLE_RE.test(parent) || seen.has(parent) || seen.size >= 64) throw new Error('invalid or incomplete circle history');
      const before = await retryRead(() => this.rpc.viewJson(parent, 'get_meta', [], this.signer));
      if (!before?.initialized || !before.archived || before.next_circle !== circle ||
        before.owner !== meta.owner || Number(before.shard_index) + 1 !== Number(meta.shard_index)) {
        throw new Error('could not verify the previous circle link');
      }
      const prevClient = current;
      current = new AgentCloudClient({
        rpcUrl: this.rpcUrl, network: this.network, circleId: parent,
        ownerAddress: this.ownerAddress || before.owner,
        signer: this.signer, keyEpoch: before.key_epoch, handle: this.handle
      });
      await current.syncKeys(null, { allowUnsignedLegacy: Boolean(before.archived) });
      let historyWrapError = '';
      if (!current.slotKey && before.owner === this.signer.address && meta.enc_meta) {
        try {
          const curInfo = decryptJsonE2E3(meta.enc_meta, prevClient.keysByEpoch, (ep) => recordAad(circle, ep, 'meta')).data;
          let pWrap = curInfo?.parent_owner_wrap || '';
          if (!pWrap) {
            const histCtx = await prevClient.getContext(`records/history/${parent.toLowerCase()}`).catch(() => null);
            if (histCtx?.body) {
              try {
                pWrap = JSON.parse(histCtx.body)?.parent_owner_wrap || '';
              } catch (err) {
                historyWrapError = `history capsule JSON parse failed: ${err?.message || err}`;
              }
            }
          }
          if (pWrap) {
            const pKey = ownerVaultKey(this.signer, circle, 1, 'parent_keys');
            try {
              const pDec = decryptJsonE2E3(
                pWrap,
                new Map([[1, pKey]]),
                recordAad(circle, 1, 'owner_parent_keys_v2', parent)
              ).data;
              if (pDec?.circle === parent && pDec?.slot_key && pDec?.keys && typeof pDec.keys === 'object') {
                for (const [epStr, kB64] of Object.entries(pDec.keys)) {
                  const epNum = Number(epStr);
                  const kBuf = Buffer.from(String(kB64), 'base64');
                  if (Number.isInteger(epNum) && epNum > 0 && kBuf.length === 32) {
                    current.keysByEpoch.set(epNum, kBuf);
                  }
                }
                const skBuf = Buffer.from(String(pDec.slot_key), 'base64');
                if (skBuf.length === 32 && current.keysByEpoch.has(Number(before.key_epoch || 1))) {
                  current.slotKey = skBuf;
                  current.keyEpoch = Number(before.key_epoch || 1);
                }
              }
            } finally { pKey.fill(0); }
          }
        } catch (err) {
          historyWrapError = err?.message || String(err);
        }
      }
      if (!current.slotKey && this.password && before.owner === this.signer.address) await current.syncKeys(this.password, { allowUnsignedLegacy: Boolean(before.archived) });
      if (!current.slotKey || !current.slotKey.equals(this.slotKey)) {
        const detail = historyWrapError ? ` (${historyWrapError})` : '';
        throw new Error(`cannot open this part of the workspace history${detail}`);
      }
      circle = parent;
      meta = before;
    }
  }

  async getStatus() {
    const meta = await this.rpc.viewJson(this.circleId, 'get_meta', [], this.signer);
    let info = null;
    if (meta.enc_meta) {
      try {
        info = decryptJsonE2E3(meta.enc_meta, this.keysByEpoch, (ep) => recordAad(this.circleId, ep, 'meta')).data;
      } catch {
        info = { locked: true };
      }
    }
    let bal = null;
    let balanceError = '';
    try {
      bal = await this.signer.balance();
    } catch (err) {
      balanceError = err?.message || String(err);
    }
    let enc = null;
    let encError = '';
    try {
      enc = await this.getEncryptedBalance();
    } catch (err) {
      encError = err?.message || String(err);
    }
    return {
      circle_id: this.circleId,
      rpc_url: this.rpcUrl,
      address: this.signer.address,
      handle: this.handle,
      balance: bal?.balance ?? null,
      ...(balanceError ? { balance_error: balanceError } : {}),
      encrypted_balance: enc?.encrypted_balance ?? null,
      encrypted_status: enc?.status || 'unavailable',
      ...(encError ? { encrypted_error: encError } : {}),
      ...(this.privacyError ? { privacy_error: this.privacyError } : {}),
      has_pvac_pubkey: Boolean(enc?.has_pvac_pubkey),
      info,
      meta,
      unlocked_epochs: Array.from(this.keysByEpoch.keys()).sort((a, b) => a - b)
    };
  }

  async getEncryptedBalance() {
    if (!this.signer?.privB64 || !this.signer?.pubB64) {
      return { ok: false, status: 'unavailable', encrypted_balance: null, cipher_present: false, has_pvac_pubkey: false };
    }
    return fetchOctraEncryptedBalance({
      rpc: this.rpc,
      rpcUrl: this.rpcUrl,
      address: this.signer.address,
      privateKeyB64: this.signer.privB64,
      publicKeyB64: this.signer.pubB64
    });
  }

  async scanStealthOutputs({ fromEpoch = 0, limit = 100 } = {}) {
    if (!this.signer?.privB64) throw new Error('primary signer key required to scan stealth outputs');
    return scanOctraStealthOutputs({
      rpc: this.rpc,
      rpcUrl: this.rpcUrl,
      privateKeyB64: this.signer.privB64,
      fromEpoch,
      limit
    });
  }

  async clearChatContext({ agent = this.handle || 'owner', note = 'started fresh chat context', onSubmitted = null } = {}) {
    const existing = await this.getContext(CHAT_SESSION_SLOT).catch(() => null);
    const clearedAt = new Date().toISOString();
    const nextEpoch = Number(existing?.rev || 0) + 1;
    const payload = JSON.stringify({
      session_epoch: nextEpoch,
      cleared_at: clearedAt,
      cleared_by: agent,
      note
    }, null, 2);
    const res = await this.putContext({
      slot: CHAT_SESSION_SLOT,
      title: 'Shared Chat Session Boundary',
      tags: ['chat', 'session'],
      pin: false,
      body: payload,
      expectedRev: existing?.rev || 0,
      agent, onSubmitted, returnPending: true
    });
    return { ...res, session_epoch: nextEpoch, cleared_at: clearedAt };
  }

  async _decryptContextRecord(raw, metadataOnly = false, omitGitBody = false) {
    if (!raw) return null;
    const dec = decryptJsonE2E3(raw.payload, this.keysByEpoch, (ep) => recordAad(this.circleId, ep, 'ctx', raw.slot_tag));
    const data = dec.data;
    if (!data?.slot || computeSlotTag(this.slotKey, data.slot) !== raw.slot_tag) throw new Error('context slot mismatch');
    if (metadataOnly || (omitGitBody && data.slot?.startsWith('records/git/'))) return {
      slot: data.slot || '', title: data.title || '', summary: data.summary || '', tags: data.tags || [],
      cid: raw.cid, rev: raw.rev, archived: Boolean(raw.archived), agent: data.agent || '',
      updated_at: data.updated_at || '', bytes: Number(data.bytes || 0), sha256: data.sha256 || ''
    };
    let body = data.body || '';
    if (Array.isArray(data.blob_ids) && data.blob_ids.length > 0) {
      const parts = [];
      for (const bid of data.blob_ids) {
        const blob = await retryRead(() => this.rpc.viewJson(this.circleId, 'get_blob', [Number(bid)], this.signer));
        if (!blob?.payload) throw new Error(`missing encrypted blob #${bid}`);
        const dBlob = decryptE2E3(blob.payload, this.keysByEpoch, (ep) => recordAad(this.circleId, ep, 'blob'));
        parts.push(dBlob.plaintext);
      }
      body = parts.join('');
    }
    const actualBytes = Buffer.byteLength(body, 'utf8');
    const actualSha = sha256Hex(body);
    if (data.bytes !== undefined && actualBytes !== Number(data.bytes)) {
      throw new Error(`context integrity error: expected ${data.bytes} bytes, got ${actualBytes}`);
    }
    if (data.sha256 && actualSha !== data.sha256) {
      throw new Error(`context integrity error: sha256 mismatch (expected ${data.sha256}, got ${actualSha})`);
    }
    return {
      cid: raw.cid,
      rev: raw.rev,
      slot: data.slot || raw.slot_tag,
      slot_tag: raw.slot_tag,
      title: data.title || data.slot || '',
      tags: Array.isArray(data.tags) ? data.tags : [],
      agent: data.agent || '',
      summary: data.summary || '',
      body,
      sha256: actualSha,
      blob_ids: data.blob_ids || [],
      pinned: Boolean(raw.pinned),
      archived: Boolean(raw.archived),
      created: raw.created,
      updated: raw.updated,
      updated_at: data.updated_at || '',
      author: raw.author,
      last_editor: raw.last_editor,
      key_epoch: dec.epoch
    };
  }

  _prepareContextDoc({ slot, title = '', body = '', summary = '', tags = [], agent = '' }) {
    const normSlot = normalizeSlotName(slot);
    const slotTag = computeSlotTag(this.slotKey, normSlot);
    const encKey = this._requireActiveKey();
    const text = String(body ?? '');
    const textBytes = Buffer.byteLength(text, 'utf8');
    const baseDoc = {
      slot: normSlot,
      title: title || normSlot,
      summary: summary || text.slice(0, 180).replace(/\s+/g, ' ').trim(),
      tags: Array.isArray(tags) ? tags.filter(Boolean) : String(tags || '').split(',').map((s) => s.trim()).filter(Boolean),
      agent: agent || this.handle || 'cli',
      body: text,
      blob_ids: [],
      sha256: sha256Hex(text),
      bytes: textBytes,
      updated_at: new Date().toISOString()
    };
    const candidate = textBytes <= INLINE_CTX_LIMIT
      ? encryptJsonE2E3(encKey, this.keyEpoch, baseDoc, recordAad(this.circleId, this.keyEpoch, 'ctx', slotTag))
      : '';
    return { normSlot, slotTag, encKey, text, textBytes, baseDoc, candidate };
  }

  preflightContextWrite(opts) {
    const { text, textBytes, candidate } = this._prepareContextDoc(opts);
    const inline = Boolean(candidate && candidate.length <= MAX_INLINE_CIPHERTEXT);
    const blobChunks = inline ? 0 : splitUtf8ByByteBudget(text, BLOB_CHUNK_UTF8_BYTES).length;
    return {
      inline,
      body_bytes: textBytes,
      envelope_chars: candidate.length,
      blob_writes: blobChunks,
      total_writes: blobChunks + 1
    };
  }

  async putContext({ slot, title = '', body = '', summary = '', tags = [], agent = '', expectedRev = null, pin = false, archive = false, onSubmitted = null, onBlobSubmitted = null, returnPending = false, onReceipt = null, submitOpts = null }) {
    const { normSlot, slotTag, encKey, text, baseDoc, candidate } = this._prepareContextDoc({ slot, title, body, summary, tags, agent });

    let useRev = expectedRev;
    if (useRev === null || useRev === undefined) {
      const cur = await this.rpc.viewJson(this.circleId, 'get_context', [slotTag], this.signer);
      useRev = cur ? Number(cur.rev) : 0;
    }

    let encPayload = candidate && candidate.length <= MAX_INLINE_CIPHERTEXT ? candidate : null;

    const blobIds = [];
    if (!encPayload) {
      const chunks = splitUtf8ByByteBudget(text, BLOB_CHUNK_UTF8_BYTES);
      for (const chunk of chunks) {
        const encChunk = encryptE2E3(encKey, this.keyEpoch, chunk, recordAad(this.circleId, this.keyEpoch, 'blob'));
        const bRes = assertOk(
          await this.signer.circleCall(this.circleId, 'put_blob', [encChunk], 10000, false, onBlobSubmitted || onSubmitted, submitOpts),
          'put_blob'
        );
        blobIds.push(Number(receiptRet(bRes, 'BlobPut')));
        onReceipt?.('chunk', blobIds.length, chunks.length);
      }
      baseDoc.body = '';
      baseDoc.blob_ids = blobIds;
      encPayload = encryptJsonE2E3(encKey, this.keyEpoch, baseDoc, recordAad(this.circleId, this.keyEpoch, 'ctx', slotTag));
    }

    const flags = (pin ? 1 : 0) | (archive ? 2 : 0);
    const result = await this.signer.circleCall(this.circleId, 'put_context',
      [slotTag, Number(useRev), flags, encPayload], 10000, false, onSubmitted, submitOpts);
    if (returnPending && result?.state === 'unknown' && result.tx_hash) return result;
    const res = assertOk(result, 'put_context');
    const cid = Number(receiptRet(res, 'ContextPut').toString().split(':')[0] || 0);
    onReceipt?.('context');
    return {
      ok: true,
      cid,
      rev: Number(useRev) >= 0 ? Number(useRev) + 1 : null,
      slot: normSlot,
      slot_tag: slotTag,
      blob_ids: blobIds,
      tx_hash: res.tx_hash,
      ou: res.ou,
      epoch: res.epoch
    };
  }

  async getRawContext(slotOrCid) {
    if (typeof slotOrCid === 'number') {
      return this.rpc.viewJson(this.circleId, 'get_context', [String(slotOrCid)], this.signer);
    }
    const str = String(slotOrCid ?? '').trim();
    if (!str) return null;
    let raw = await this.rpc.viewJson(this.circleId, 'get_context', [computeSlotTag(this.slotKey, str)], this.signer);
    if (!raw && /^\d+$/.test(str)) {
      raw = await this.rpc.viewJson(this.circleId, 'get_context', [str], this.signer);
    }
    return raw || null;
  }

  async getContext(slotOrCid) {
    const raw = await this.getRawContext(slotOrCid);
    if (!raw) return null;
    return this._decryptContextRecord(raw);
  }

  async _collectContexts({ includeArchived = false, maxItems = Infinity, strict = false, metadataOnly = false, omitGitBody = false } = {}) {
    const items = [];
    const seenIds = new Set();
    let cursor = 0;
    let total = 0;
    let truncated = false;
    let legacyTruncated = false;

    while (items.length < maxItems) {
      const res = await retryRead(() => this.rpc.viewJson(
        this.circleId,
        'get_contexts',
        [1, 50, includeArchived ? 1 : 0, 0, cursor],
        this.signer
      ));
      total = Number(res?.total || total);
      const batch = Array.isArray(res?.contexts) ? res.contexts : [];
      for (const raw of batch) {
        if (seenIds.has(raw.cid)) continue;
        seenIds.add(raw.cid);
        try {
          items.push(await this._decryptContextRecord(raw, metadataOnly, omitGitBody));
        } catch (err) {
          if (strict) throw err;
          items.push({ cid: raw.cid, rev: raw.rev, slot_tag: raw.slot_tag, locked: true, error: err.message });
        }
      }
      const nextCur = Number(res?.next_cursor || 0);
      if (Boolean(res?.truncated) && !nextCur) {
        legacyTruncated = true;
        break;
      }
      truncated = Boolean(res?.truncated) || nextCur > 0;
      if (!nextCur || (cursor > 0 && nextCur >= cursor)) {
        truncated = false;
        break;
      }
      cursor = nextCur;
    }

    if (legacyTruncated && total > 0) {
      for (let cid = total; cid >= 1 && items.length < maxItems; cid--) {
        if (seenIds.has(cid)) continue;
        const raw = await retryRead(() => this.rpc.viewJson(this.circleId, 'get_context', [String(cid)], this.signer));
        if (!raw) continue;
        if (!includeArchived && raw.archived) continue;
        seenIds.add(raw.cid);
        try {
          items.push(await this._decryptContextRecord(raw, metadataOnly, omitGitBody));
        } catch (err) {
          if (strict) throw err;
          items.push({ cid: raw.cid, rev: raw.rev, slot_tag: raw.slot_tag, locked: true, error: err.message });
        }
      }
      truncated = false;
    }

    return { total, truncated, items };
  }

  async listContexts({ page = 1, limit = 25, includeArchived = false, strict = false } = {}) {
    const p = Math.max(1, Number(page || 1));
    const lim = Math.max(1, Number(limit || 25));
    const all = await this._collectContexts({ includeArchived, maxItems: Infinity, strict, omitGitBody: true });
    const items = all.items.filter(c => !c.slot?.startsWith('records/git/') && !c.slot?.startsWith('records/history/') && !isChatSyncSlot(c.slot));
    const total = all.total - (all.items.length - items.length);
    items.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || Number(b.updated || 0) - Number(a.updated || 0));
    const start = (p - 1) * lim;
    const slice = items.slice(start, start + lim);
    return { total, page: p, limit: lim, truncated: start + lim < items.length, contexts: slice };
  }

  _decryptHandoffRecord(raw) {
    if (!raw) return null;
    const dec = decryptJsonE2E3(raw.payload, this.keysByEpoch, (ep) => recordAad(this.circleId, ep, 'handoff'));
    const data = dec.data;
    let result = null;
    if (raw.result) {
      try {
        result = decryptJsonE2E3(raw.result, this.keysByEpoch, (ep) => recordAad(this.circleId, ep, 'handoff_result', String(raw.hid))).data;
      } catch {
        result = { locked: true };
      }
    }
    return {
      hid: raw.hid,
      status: STATUS_NAMES[raw.status] || String(raw.status),
      status_code: raw.status,
      priority: PRIORITY_NAMES[raw.priority] || String(raw.priority),
      priority_code: raw.priority,
      from_agent: data.from_agent || '',
      to_agent: canonicalAgent(data.to_agent) || 'any',
      title: data.title || '',
      summary: data.summary || '',
      body: data.body || '',
      next_steps: Array.isArray(data.next_steps) ? data.next_steps : [],
      refs: Array.isArray(data.refs) ? data.refs : [],
      ctx_slots: Array.isArray(data.ctx_slots) ? data.ctx_slots : [],
      private: Boolean(data.private || canonicalAgent(data.to_agent) === 'local'),
      ctx_cid: raw.ctx_cid,
      notes: raw.notes,
      lease_until: raw.lease_until,
      lease_expired: Boolean(raw.lease_expired),
      created: raw.created,
      updated: raw.updated,
      created_at: data.created_at || '',
      author: raw.author,
      claimer: raw.claimer,
      result,
      key_epoch: dec.epoch
    };
  }

  async createHandoff({ fromAgent = '', toAgent = 'any', title, summary = '', body = '', nextSteps = [], refs = [], ctxSlot = '', ctxCid = 0, priority = 'normal', isPrivate = false }) {
    if (!title || !String(title).trim()) throw new Error('handoff title required');
    const encKey = this._requireActiveKey();
    let linkedCid = Number(ctxCid || 0);
    const ctxSlots = [];
    if (ctxSlot) {
      const slots = Array.isArray(ctxSlot) ? ctxSlot : String(ctxSlot).split(',').map((s) => s.trim()).filter(Boolean);
      for (const s of slots) {
        const norm = normalizeSlotName(s);
        ctxSlots.push(norm);
        if (!linkedCid) {
          const found = await this.rpc.viewJson(this.circleId, 'get_context', [computeSlotTag(this.slotKey, norm)], this.signer);
          if (found?.cid) linkedCid = Number(found.cid);
        }
      }
    }

    const dest = canonicalAgent(toAgent) || 'any';
    const doc = {
      from_agent: fromAgent || this.handle || 'cli',
      to_agent: dest,
      title: String(title).trim(),
      summary: String(summary || '').trim(),
      body: String(body || ''),
      next_steps: Array.isArray(nextSteps) ? nextSteps.filter(Boolean) : String(nextSteps || '').split('\n').map((s) => s.trim()).filter(Boolean),
      refs: Array.isArray(refs) ? refs.filter(Boolean) : String(refs || '').split(',').map((s) => s.trim()).filter(Boolean),
      ctx_slots: ctxSlots,
      ...(isPrivate || dest === 'local' ? { private: true } : {}),
      created_at: new Date().toISOString()
    };
    const encPayload = encryptJsonE2E3(encKey, this.keyEpoch, doc, recordAad(this.circleId, this.keyEpoch, 'handoff'));
    const pCode = parsePriorityName(priority);
    const res = assertOk(
      await this.signer.circleCall(this.circleId, 'create_handoff', [pCode, linkedCid, encPayload]),
      'create_handoff'
    );
    const hid = Number(receiptRet(res, 'HandoffCreated'));
    return { ok: true, hid, priority: PRIORITY_NAMES[pCode], ctx_cid: linkedCid, tx_hash: res.tx_hash, epoch: res.epoch };
  }

  async importHandoff({
    statusCode = 0,
    priorityCode = 1,
    ctxCid = 0,
    leaseUntil = 0,
    author,
    claimer = '',
    fromAgent = '',
    toAgent = 'any',
    title,
    summary = '',
    body = '',
    nextSteps = [],
    refs = [],
    ctxSlots = [],
    isPrivate = false,
    createdAt = ''
  }) {
    const encKey = this._requireActiveKey();
    const doc = {
      from_agent: fromAgent || this.handle || 'cli',
      to_agent: toAgent || 'any',
      title: String(title || '').trim(),
      summary: String(summary || '').trim(),
      body: String(body || ''),
      next_steps: Array.isArray(nextSteps) ? nextSteps.filter(Boolean) : [],
      refs: Array.isArray(refs) ? refs.filter(Boolean) : [],
      ctx_slots: Array.isArray(ctxSlots) ? ctxSlots.filter(Boolean) : [],
      ...(isPrivate || toAgent === 'local' ? { private: true } : {}),
      created_at: createdAt || new Date().toISOString()
    };
    const encPayload = encryptJsonE2E3(encKey, this.keyEpoch, doc, recordAad(this.circleId, this.keyEpoch, 'handoff'));
    const res = assertOk(
      await this.signer.circleCall(this.circleId, 'import_handoff', [
        Number(statusCode),
        Number(priorityCode),
        Number(ctxCid || 0),
        Number(leaseUntil || 0),
        author || this.signer.address,
        claimer || '',
        encPayload,
        ''
      ]),
      'import_handoff'
    );
    const hid = Number(receiptRet(res, 'HandoffImported'));
    return { ok: true, hid, tx_hash: res.tx_hash, epoch: res.epoch };
  }

  async getHandoff(hid, includeNotes = true, strict = false) {
    const raw = await retryRead(() => this.rpc.viewJson(this.circleId, 'get_handoff', [Number(hid)], this.signer));
    if (!raw) return null;
    const hf = this._decryptHandoffRecord(raw);
    if (includeNotes) {
      const allNotes = [];
      let offset = 0;
      const maxPages = Math.max(10, Number(raw.notes || 0) + 2);
      for (let i = 0; i < maxPages; i++) {
        const nRaw = await retryRead(() => this.rpc.viewJson(this.circleId, 'get_handoff_notes', [Number(hid), offset, 50], this.signer));
        const batch = Array.isArray(nRaw?.notes) ? nRaw.notes : [];
        for (const n of batch) allNotes.push(n);
        const nextOff = Number(nRaw?.next_offset || 0);
        if (!nextOff || nextOff <= offset || !batch.length) break;
        offset = nextOff;
      }
      if (strict && allNotes.length < Number(raw.notes || 0)) {
        throw new Error(`incomplete timeline read for handoff #${hid} (${allNotes.length} of ${raw.notes})`);
      }
      hf.timeline = allNotes.map((n) => {
        try {
          const d = decryptJsonE2E3(n.payload, this.keysByEpoch, (ep) => recordAad(this.circleId, ep, 'handoff_note', String(hid)));
          return { seq: n.seq, created: n.created, author: n.author, ...d.data, key_epoch: d.epoch };
        } catch (err) {
          if (strict) throw err;
          return { seq: n.seq, created: n.created, author: n.author, locked: true, error: err.message };
        }
      });
    }
    return hf;
  }

  async listHandoffs({ status = 'all', toAgent = '', page = 1, limit = 25, strict = false } = {}) {
    const stCode = parseStatusName(status);
    const p = Math.max(1, Number(page || 1));
    const lim = Math.max(1, Number(limit || 25));
    const start = (p - 1) * lim;
    const need = start + lim;
    const want = toAgent ? String(canonicalAgent(toAgent)).toLowerCase() : '';

    const matched = [];
    const seenIds = new Set();
    let cursor = 0;
    let total = 0;
    let epoch = 0;
    let hasMoreOnchain = false;
    let nextCursor = 0;
    let legacyTruncated = false;

    const pushRaw = (raw) => {
      if (!raw || seenIds.has(raw.hid)) return;
      seenIds.add(raw.hid);
      let item;
      try {
        item = this._decryptHandoffRecord(raw);
      } catch (err) {
        if (strict) throw err;
        item = { hid: raw.hid, status: STATUS_NAMES[raw.status] || String(raw.status), locked: true, error: err.message };
      }
      if (want) {
        if (item.locked) return;
        const dest = String(item.to_agent || '').toLowerCase();
        if (dest !== want && dest !== 'any') return;
      }
      matched.push(item);
    };

    while (matched.length < need) {
      const res = await retryRead(() => this.rpc.viewJson(this.circleId, 'get_handoffs', [stCode, 1, 50, cursor], this.signer));
      total = Number(res?.total || total);
      epoch = Number(res?.epoch || epoch);
      const batch = Array.isArray(res?.handoffs) ? res.handoffs : [];
      for (const raw of batch) pushRaw(raw);
      nextCursor = Number(res?.next_cursor || 0);
      if (Boolean(res?.truncated) && !nextCursor) {
        legacyTruncated = true;
        break;
      }
      if (!nextCursor || (cursor > 0 && nextCursor >= cursor)) {
        hasMoreOnchain = false;
        break;
      }
      hasMoreOnchain = true;
      cursor = nextCursor;
    }

    if (legacyTruncated && total > 0) {
      for (let hid = total; hid >= 1 && matched.length < need; hid--) {
        if (seenIds.has(hid)) continue;
        const raw = await retryRead(() => this.rpc.viewJson(this.circleId, 'get_handoff', [hid], this.signer));
        if (!raw) continue;
        const expired = raw.status === 1 && Boolean(raw.lease_expired);
        const stOk = stCode < 0
          ? true
          : (stCode === 0 ? (raw.status === 0 || expired) : (stCode === 1 ? (raw.status === 1 && !expired) : raw.status === stCode));
        if (!stOk) continue;
        pushRaw(raw);
      }
      hasMoreOnchain = false;
    }

    const items = matched.slice(start, need);
    const truncated = hasMoreOnchain || matched.length > need;
    return { total, page: p, limit: lim, epoch, truncated, next_cursor: nextCursor, handoffs: items };
  }

  async claimHandoff(hid, { lease = 300, agent = '', note = '' } = {}) {
    const encKey = this._requireActiveKey();
    let encNote = '';
    if (note) {
      encNote = encryptJsonE2E3(
        encKey,
        this.keyEpoch,
        { kind: 'claim', agent: agent || this.handle || 'cli', body: note, created_at: new Date().toISOString() },
        recordAad(this.circleId, this.keyEpoch, 'handoff_note', String(hid))
      );
    }
    const res = assertOk(
      await this.signer.circleCall(this.circleId, 'claim_handoff', [Number(hid), Number(lease), encNote]),
      'claim_handoff'
    );
    const until = Number(String(receiptRet(res, 'HandoffClaimed')).split(':').pop() || 0);
    return { ok: true, hid: Number(hid), lease_until: until, tx_hash: res.tx_hash, epoch: res.epoch };
  }

  async addHandoffNote(hid, fields) {
    return this._writeHandoffNote(hid, fields);
  }

  async _writeHandoffNote(hid, { agent = '', body = '', refs = [] }, original = null) {
    if (!body || !String(body).trim()) throw new Error('note body required');
    const encKey = this._requireActiveKey();
    const encNote = encryptJsonE2E3(
      encKey,
      this.keyEpoch,
      {
        agent: agent || this.handle || 'cli',
        body: String(body),
        refs: Array.isArray(refs) ? refs.filter(Boolean) : [],
        ...(original?.kind === 'claim' ? { kind: 'claim' } : {}),
        created_at: original?.created_at || new Date().toISOString()
      },
      recordAad(this.circleId, this.keyEpoch, 'handoff_note', String(hid))
    );
    const res = assertOk(
      await this.signer.circleCall(this.circleId, 'add_handoff_note', [Number(hid), encNote]),
      'add_handoff_note'
    );
    const seq = Number(String(receiptRet(res, 'HandoffNote')).split(':').pop() || 0);
    return { ok: true, hid: Number(hid), seq, tx_hash: res.tx_hash, epoch: res.epoch };
  }

  async updateHandoffStatus(hid, statusName, { agent = '', summary = '', body = '', refs = [] } = {}) {
    const code = statusName === 'release' ? 0 : parseStatusName(statusName);
    if (code !== 0 && code !== 2 && code !== 3) throw new Error('status must be release (0), done (2), or cancelled (3)');
    let encRes = '';
    if (summary || body || (Array.isArray(refs) && refs.length)) {
      const encKey = this._requireActiveKey();
      encRes = encryptJsonE2E3(
        encKey,
        this.keyEpoch,
        {
          agent: agent || this.handle || 'cli',
          summary: String(summary || ''),
          body: String(body || ''),
          refs: Array.isArray(refs) ? refs.filter(Boolean) : [],
          completed_at: new Date().toISOString()
        },
        recordAad(this.circleId, this.keyEpoch, 'handoff_result', String(hid))
      );
    }
    const res = assertOk(
      await this.signer.circleCall(this.circleId, 'complete_handoff', [Number(hid), code, encRes]),
      'complete_handoff'
    );
    return { ok: true, hid: Number(hid), status: STATUS_NAMES[code], tx_hash: res.tx_hash, epoch: res.epoch };
  }

  async listMembers(page = 1, limit = 50) {
    const res = await this.rpc.viewJson(this.circleId, 'get_members', [page, limit], this.signer);
    const members = (res.members || []).map((m) => {
      let profile = null;
      if (m.enc_profile) {
        try {
          profile = decryptJsonE2E3(m.enc_profile, this.keysByEpoch, (ep) => recordAad(this.circleId, ep, 'profile', m.addr)).data;
        } catch {
          profile = { locked: true };
        }
      }
      return { ...m, profile };
    });
    return { total: res.total, truncated: Boolean(res.truncated), members };
  }

  async addMember({ addr, role = 0, encPubkey = '', label = '' }) {
    if (!CIRCLE_RE.test(addr || '')) throw new Error('valid member oct... address required');
    const encKey = this._requireActiveKey();
    const info = await this.rpc.viewJson(this.circleId, 'get_meta', [], this.signer);
    if (info?.owner !== this.signer.address || info.version !== EXPECTED_WASM_VERSION) {
      throw new Error('member changes require the owner and a new Circle with signed member envelopes. run octra security');
    }
    let encProfile = '';
    if (label) {
      encProfile = encryptJsonE2E3(
        encKey,
        this.keyEpoch,
        { label, updated_at: new Date().toISOString() },
        recordAad(this.circleId, this.keyEpoch, 'profile', addr)
      );
    }
    const res = assertOk(
      await this.signer.circleCall(this.circleId, 'set_member', [addr, 1, Number(role), encPubkey, encProfile]),
      'set_member'
    );
    let wrappedTx = null;
    if (encPubkey) {
      const bundle = Buffer.concat([encKey, this.slotKey]);
      const wrap = await wrapEpochForMember(bundle, encPubkey, this.circleId, this.keyEpoch, addr, this.signer);
      const wRes = assertOk(
        await this.signer.circleCall(this.circleId, 'set_member_keys', [this.keyEpoch, `${addr} ${wrap}`]),
        'set_member_keys'
      );
      wrappedTx = wRes.tx_hash;
    }
    return { ok: true, addr, role: Number(role), tx_hash: res.tx_hash, wrapped_tx: wrappedTx };
  }

  async rotateKeyEpoch({ revokeAddr = '', password = this.password, newPassword = '', includeOwnerWrap = 'auto' }) {
    if (typeof password !== 'string' || password.length < 12) throw new Error('workspace password required to rotate key epoch');
    if (newPassword !== '' && newPassword !== null && newPassword !== undefined && (typeof newPassword !== 'string' || newPassword.length < 12)) {
      throw new Error('new password must be at least 12 characters');
    }
    const meta = await this.rpc.viewJson(this.circleId, 'get_meta', [], this.signer);
    if (meta?.owner !== this.signer.address || meta.version !== EXPECTED_WASM_VERSION) {
      throw new Error('rotation requires the owner and a new Circle with signed member envelopes. run octra security');
    }
    const roster = await this.listAllMembers();
    if (roster.members.length !== roster.total) throw new Error('incomplete member list. no key rotation submitted');
    const ownerRec = roster.members.find(m => m.addr === this.signer.address);
    const needOwnerWrap = includeOwnerWrap === true || (includeOwnerWrap === 'auto' && Boolean(ownerRec?.enc_pubkey));
    const nextEp = Number(meta.key_epoch) + 1;
    if (nextEp > 128) {
      throw new Error('workspace reached the 128-epoch key rotation limit. run rollover to start a fresh Circle shard.');
    }
    const bundle = generateEpochBundle(this.slotKey);
    const kek = derivePasswordKek(password, this.circleId, meta.salt);
    let pwWrap;
    try {
      pwWrap = wrapEpochWithPassword(bundle.raw, password, this.circleId, meta.salt, nextEp, kek);
    } finally { kek.fill(0); }
    let ownerWrap = '';
    if (needOwnerWrap) {
      const p256 = await deriveP256FromSeed(this.signer.privB64);
      ownerWrap = await wrapEpochForMember(bundle.raw, p256.pubB64, this.circleId, nextEp, this.signer.address, this.signer);
    }

    if (!meta?.enc_meta) {
      throw new Error(`missing encrypted workspace metadata for epoch ${nextEp}. refusing to rotate key epoch`);
    }
    let newEncMeta = '';
    try {
      const curInfo = decryptJsonE2E3(meta.enc_meta, this.keysByEpoch, (ep) => recordAad(this.circleId, ep, 'meta')).data;
      newEncMeta = encryptJsonE2E3(bundle.encKey, nextEp, curInfo, recordAad(this.circleId, nextEp, 'meta'));
    } catch (err) {
      throw new Error(`cannot re-encrypt workspace metadata for epoch ${nextEp}: ${err?.message || err}`, { cause: err });
    }

    const rotRes = assertOk(
      await this.signer.circleCall(this.circleId, 'rotate_key_epoch', [revokeAddr || '', pwWrap, ownerWrap, newEncMeta]),
      'rotate_key_epoch'
    );
    this.keyEpoch = nextEp;
    this.keysByEpoch.set(nextEp, bundle.encKey);

    const wrapLines = [];
    for (const m of roster.members) {
      if (!m.allowed || m.addr === this.signer.address || m.addr === revokeAddr || !m.enc_pubkey) continue;
      const w = await wrapEpochForMember(bundle.raw, m.enc_pubkey, this.circleId, nextEp, m.addr, this.signer);
      wrapLines.push(`${m.addr} ${w}`);
    }
    const receipts = [];
    for (let i = 0; i < wrapLines.length; i += 32) {
      const wRes = assertOk(
        await this.signer.circleCall(this.circleId, 'set_member_keys', [nextEp, wrapLines.slice(i, i + 32).join('\n')]),
        'set_member_keys'
      );
      receipts.push(wRes.tx_hash);
    }
    let pwChange = null;
    if (newPassword) {
      pwChange = await this.changePassword(newPassword);
    }
    const revokeWarning = revokeAddr
      ? (pwChange
          ? 'Past data remains readable with old keys held by the revoked member.'
          : 'Past data remains readable with old keys. If the owner password was shared, rotate the password or use a new wallet and Circle.')
      : '';
    return { ok: true, key_epoch: nextEp, revoked: revokeAddr || null, rewrapped_members: wrapLines.length,
      pq_mode: (!needOwnerWrap && wrapLines.length === 0) ? 'symmetric-only' : 'hybrid-ecdh',
      tx_hash: rotRes.tx_hash, rewrapped_tx: receipts[0] || null, rewrapped_txs: receipts,
      ...(pwChange ? { password_rotated: true, password_tx: pwChange.tx_hash, vault_tx: pwChange.vault_tx, vault_v2: pwChange.vault_v2 } : {}),
      ...(revokeWarning ? { warning: revokeWarning } : {}) };
  }

  async changePassword(newPassword, { syncOnchainVault = 'auto' } = {}) {
    if (typeof newPassword !== 'string' || newPassword.length < 12) throw new Error('new password must be at least 12 characters');
    if (this.password) {
      await this.syncKeys(this.password);
    }
    const newSalt = randomSaltHex(16);
    const newKek = derivePasswordKek(newPassword, this.circleId, newSalt);
    const lines = [];
    try {
      for (let e = 1; e <= this.keyEpoch; e++) {
        const ek = this.keysByEpoch.get(e);
        if (!ek) throw new Error(`cannot re-wrap missing key for epoch ${e}`);
        const bundle = Buffer.concat([ek, this.slotKey]);
        const wrap = wrapEpochWithPassword(bundle, newPassword, this.circleId, newSalt, e, newKek);
        unwrapEpochWithPassword(wrap, newPassword, this.circleId, newSalt, e, newKek);
        lines.push(`${e} ${wrap}`);
      }
    } finally { newKek.fill(0); }
    const pwRes = assertOk(
      await this.signer.circleCall(this.circleId, 'update_pw_wraps', [newSalt, lines.join('\n'), '']),
      'update_pw_wraps'
    );
    let vaultTx = null;
    const curVault = await this.rpc.viewJson(this.circleId, 'get_vault', [this.signer.address], this.signer);
    const useHandle = curVault?.handle || this.handle || 'owner';
    const newVault = createVaultV2({
      address: this.signer.address,
      public_key: this.signer.pubB64,
      private_key: this.signer.privB64
    }, newPassword);
    const shouldRegisterVault = syncOnchainVault === true || (syncOnchainVault === 'auto' && Boolean(curVault?.exists));
    if (shouldRegisterVault) {
      const vRes = assertOk(
        await this.signer.circleCall(this.circleId, 'register_vault', [useHandle, newVault]),
        'register_vault'
      );
      vaultTx = vRes.tx_hash;
    }
    this.password = newPassword;
    return { ok: true, rewrapped_epochs: lines.length, tx_hash: pwRes.tx_hash, vault_tx: vaultTx, vault_v2: newVault };
  }

  async updateOwnProfile(profileObj) {
    const encKey = this._requireActiveKey();
    const [curMember, meta] = await Promise.all([
      this.rpc.viewJson(this.circleId, 'get_member', [this.signer.address], this.signer).catch(() => null),
      this.rpc.viewJson(this.circleId, 'get_meta', [], this.signer).catch(() => null)
    ]);
    const keepP256 = Boolean(curMember?.enc_pubkey) || Boolean(meta?.owner && meta.owner !== this.signer.address);
    const p256Pub = keepP256 ? (await deriveP256FromSeed(this.signer.privB64)).pubB64 : '';
    const encProfile = encryptJsonE2E3(
      encKey,
      this.keyEpoch,
      { ...profileObj, updated_at: new Date().toISOString() },
      recordAad(this.circleId, this.keyEpoch, 'profile', this.signer.address)
    );
    const res = assertOk(
      await this.signer.circleCall(this.circleId, 'set_profile', [p256Pub, encProfile]),
      'set_profile'
    );
    return { ok: true, tx_hash: res.tx_hash };
  }

  async listAllMembers() {
    const seen = new Set();
    const all = [];
    let page = 1;
    let total = 0;
    let limit = 50;
    while (true) {
      const res = await this.listMembers(page, limit);
      total = Number(res.total || total);
      const batch = Array.isArray(res.members) ? res.members : [];
      if (res.truncated && limit > 10) {
        limit = Math.max(10, Math.floor(limit / 2));
        page = 1;
        seen.clear();
        all.length = 0;
        continue;
      }
      if (!batch.length) break;
      for (const m of batch) {
        if (!m?.addr || seen.has(m.addr)) continue;
        seen.add(m.addr);
        all.push(m);
      }
      if (all.length >= total || (batch.length < limit && !res.truncated)) break;
      page += 1;
    }
    return { total, members: all };
  }

  async _setReadOnlyWithRecovery(circleId, flag, label, attempts = 3) {
    const want = Boolean(flag);
    const arg = want ? 1 : 0;
    let lastErr = null;
    for (let i = 0; i < attempts; i++) {
      let res = null;
      try {
        res = await this.signer.circleCall(circleId, 'set_read_only', [arg]);
        if (res?.ok) return { ok: true, recovered: false };
        lastErr = new Error(`${label} failed: ${res?.receipt_error || res?.tx_error || res?.state || 'unknown error'}`);
      } catch (err) {
        lastErr = err;
      }
      try {
        const check = await retryRead(async () => {
          const m = await this.rpc.viewJson(circleId, 'get_meta', [], this.signer);
          if (!m || typeof m.read_only !== 'boolean') {
            throw new Error('incomplete metadata response');
          }
          return m;
        });
        if (check.read_only === want) {
          return { ok: true, recovered: true };
        }
      } catch (err) {
        if (!lastErr) lastErr = err;
      }
      if (i + 1 < attempts) await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
    return { ok: false, error: lastErr || new Error(`${label} failed`) };
  }

  async setReadOnly(flag) {
    const res = await this._setReadOnlyWithRecovery(this.circleId, Boolean(flag), `set_read_only(${flag ? 1 : 0})`, 3);
    if (!res.ok) throw res.error;
    return { ok: true, circle_id: this.circleId, read_only: Boolean(flag), recovered: res.recovered };
  }

  async rollover(wasmPath, password = this.password) {
    if (!password) throw new Error('password required for shard rollover');
    const parentCircle = this.circleId;
    if (this.privacyClass && this.privacyClass !== 'public') {
      throw new Error(`rollover is currently supported only for public circles (source circle is ${this.privacyClass}). bundled spawn_next creates a public child circle`);
    }
    if (this.rpc._authCircles.has(parentCircle)) {
      throw new Error('rollover is currently supported only for public circles (source circle requires signed view auth). bundled spawn_next creates a public child circle');
    }
    let verifiedPublic = this.privacyClass === 'public';
    if (verifiedPublic && this.circleModes) {
      const bMode = this.circleModes.browser_mode ? String(this.circleModes.browser_mode).toLowerCase() : 'gateway_allowed';
      const rMode = this.circleModes.resource_mode ? String(this.circleModes.resource_mode).toLowerCase() : 'public_resources';
      if (bMode !== 'gateway_allowed' || rMode !== 'public_resources') {
        throw new Error(`rollover refused: source circle mode (public/${bMode}/${rMode}) would downgrade to a public child circle`);
      }
    }
    if (!verifiedPublic) {
      let info = null;
      let infoErr = null;
      try {
        const res = await this.rpc.circleInfo(parentCircle, this.signer);
        if (res && typeof res === 'object') info = res;
      } catch (err) {
        infoErr = err;
      }
      if (!info?.privacy_class) {
        const causeNote = infoErr ? ` (${infoErr.message || infoErr})` : '';
        throw new Error(`rollover refused: unable to verify that source circle ${parentCircle} is public${causeNote}. bundled spawn_next creates a public child circle`, infoErr ? { cause: infoErr } : undefined);
      }
      const pCls = String(info.privacy_class).toLowerCase();
      const bMode = info.browser_mode ? String(info.browser_mode).toLowerCase() : 'gateway_allowed';
      const rMode = info.resource_mode ? String(info.resource_mode).toLowerCase() : 'public_resources';
      if (pCls !== 'public' || bMode !== 'gateway_allowed' || rMode !== 'public_resources') {
        throw new Error(`rollover refused: source circle mode (${pCls}/${bMode}/${rMode}) would downgrade to a public child circle`);
      }
      verifiedPublic = true;
    }

    const meta0 = await retryRead(() => this.rpc.viewJson(parentCircle, 'get_meta', [], this.signer));
    if (meta0.owner !== this.signer.address) throw new Error('only owner can rollover');
    if (meta0.archived) throw new Error('source circle is already archived');
    if (meta0.write_seq === undefined || meta0.write_seq === null) {
      throw new Error('rollover unsupported on source circle without write_seq guard: run "octra upgrade" first');
    }

    const preRoster = await this.listAllMembers();
    const preExpectedMembers = Number(meta0.indexed_members || meta0.member_count || preRoster.members.length);
    if (preRoster.members.length < preExpectedMembers) {
      throw new Error(`rollover refused: incomplete member roster (${preRoster.members.length} of ${preExpectedMembers})`);
    }
    try {
      const preSecrets = await this._collectSecrets({ includeArchived: false, kind: 'all', maxItems: Infinity, strict: true });
      for (const sm of preSecrets.items) {
        const full = await this.getSecret(sm.sid, { callerRole: 'owner' });
        if (!full) throw new Error(`missing secret #${sm.sid}`);
      }
    } catch (err) {
      throw new Error(`rollover refused before locking parent: ${err.message || err}. Recover legacy records with "octra secret get <id> --legacy-recovery" and re-save them first.`);
    }

    const parentEk = await AgentCloudClient._fetchAllEpochKeys(this.rpc, parentCircle, this.signer.address, this.signer);
    const parentPw = Array.isArray(parentEk?.pw_wraps) ? parentEk.pw_wraps.at(-1) : null;
    if (!parentPw) throw new Error('rollover refused: parent password wrap missing');
    const preKekCache = new Map();
    try {
      unwrapEpochWithPassword(parentPw.wrap, password, parentCircle, parentEk.salt || meta0.salt, parentPw.epoch, preKekCache);
    } finally {
      for (const k of preKekCache.values()) k.fill(0);
    }

    const origReadOnly = Boolean(meta0.read_only);
    let lockedParent = false;
    let sealedToChild = '';
    let spawnedChild = '';
    let childBundle = null;
    let sealAttempted = false;
    const migratedCounts = { members: 0, contexts: 0, handoffs: 0, secrets: 0 };

    try {
      if (!origReadOnly) {
        lockedParent = true;
        const lockRes = await this._setReadOnlyWithRecovery(parentCircle, true, 'parent.set_read_only(1)', 3);
        if (!lockRes.ok) throw lockRes.error;
      }

      const meta = await retryRead(() => this.rpc.viewJson(parentCircle, 'get_meta', [], this.signer));
      const snapSeq = Number(meta.write_seq);

      const codeB64 = fs.readFileSync(wasmPath).toString('base64');
      const sp = assertOk(await this.signer.circleCall(parentCircle, 'spawn_next', [codeB64]), 'spawn_next');
      const nextId = String(receiptRet(sp, 'ShardSpawned'));
      if (!CIRCLE_RE.test(nextId)) throw new Error(`invalid spawned circle id: ${nextId}`);
      spawnedChild = nextId;

      const roster = await this.listAllMembers();
      const expectedMembers = Number(meta.indexed_members || meta.member_count || roster.members.length);
      if (roster.members.length < expectedMembers) {
        throw new Error(`incomplete roster read during rollover (${roster.members.length} of ${expectedMembers})`);
      }
      const ownerRec = roster.members.find(m => m.addr === this.signer.address);
      const ownerP256Pub = ownerRec?.enc_pubkey ? (await deriveP256FromSeed(this.signer.privB64)).pubB64 : '';

      const newSalt = randomSaltHex(16);
      const bundle = generateEpochBundle(this.slotKey);
      childBundle = bundle;
      const kek = derivePasswordKek(password, nextId, newSalt);
      let pwWrap;
      try {
        pwWrap = wrapEpochWithPassword(bundle.raw, password, nextId, newSalt, 1, kek);
      } finally { kek.fill(0); }
      const curInfo = decryptJsonE2E3(meta.enc_meta, this.keysByEpoch, (ep) => recordAad(parentCircle, ep, 'meta')).data;
      const childInfo = { ...curInfo };
      delete childInfo.parent_owner_wrap;
      let overflowParentWrap = '';
      let expectedParentWrap = '';
      if (!ownerP256Pub) {
        const parentKeysObj = {};
        for (const [ep, k] of this.keysByEpoch.entries()) {
          parentKeysObj[String(ep)] = Buffer.from(k).toString('base64');
        }
        const pKey = ownerVaultKey(this.signer, nextId, 1, 'parent_keys');
        try {
          const pWrap = encryptJsonE2E3(
            pKey,
            1,
            { circle: parentCircle, slot_key: this.slotKey.toString('base64'), keys: parentKeysObj },
            recordAad(nextId, 1, 'owner_parent_keys_v2', parentCircle),
            { pad: false }
          );
          expectedParentWrap = pWrap;
          const candidateInfo = { ...childInfo, parent_owner_wrap: pWrap };
          if (Buffer.byteLength(JSON.stringify(candidateInfo), 'utf8') <= 1450) {
            childInfo.parent_owner_wrap = pWrap;
          } else {
            overflowParentWrap = pWrap;
          }
        } finally { pKey.fill(0); }
      }
      const encMeta = encryptJsonE2E3(bundle.encKey, 1, childInfo, recordAad(nextId, 1, 'meta'));
      const encProf = encryptJsonE2E3(bundle.encKey, 1, { label: this.handle || 'owner' }, recordAad(nextId, 1, 'profile', this.signer.address));

      assertOk(
        await this.signer.circleCall(nextId, 'init', [encMeta, newSalt, pwWrap, parentCircle, Number(meta.shard_index || 1) + 1, ownerP256Pub, encProf]),
        'child.init'
      );

      const wraps = [];
      let ownerHandle = this.handle || '';
      let ownerHasVault = false;
      for (const m of roster.members) {
        const v = await retryRead(() => this.rpc.viewJson(parentCircle, 'get_vault', [m.addr], this.signer));
        if (m.addr === this.signer.address && v?.handle) ownerHandle = v.handle;
        if (m.addr === this.signer.address) ownerHasVault = Boolean(v?.exists);
        assertOk(
          await this.signer.circleCall(nextId, 'import_member', [m.addr, m.role, m.allowed ? 1 : 0, m.enc_pubkey || '', '', v?.handle || '', v?.vault || '']),
          `import_member(${m.addr})`
        );
        if (m.allowed && m.enc_pubkey) {
          wraps.push(`${m.addr} ${await wrapEpochForMember(bundle.raw, m.enc_pubkey, nextId, 1, m.addr, this.signer)}`);
        }
      }
      for (let i = 0; i < wraps.length; i += 32) {
        const batch = wraps.slice(i, i + 32);
        assertOk(await this.signer.circleCall(nextId, 'set_member_keys', [1, batch.join('\n')]), 'child.set_member_keys');
      }

      const childClient = new AgentCloudClient({
        rpcUrl: this.rpcUrl,
        network: this.network,
        circleId: nextId,
        signer: { address: this.signer.address, public_key: this.signer.pubB64, private_key: this.signer.privB64 },
        keyEpoch: 1,
        keysByEpoch: new Map([[1, bundle.encKey]]),
        slotKey: this.slotKey,
        password,
        handle: ownerHandle
      });

      const histSlot = `records/history/${parentCircle.toLowerCase()}`;
      if (overflowParentWrap) {
        await childClient.putContext({
          slot: histSlot,
          title: 'parent history keys',
          body: JSON.stringify({ parent_owner_wrap: overflowParentWrap }),
          tags: ['system', 'history'],
          agent: 'owner',
          archive: true,
          expectedRev: 0
        });
      }

      const parentHandoffsRes = await this.listHandoffs({ status: 'all', page: 1, limit: 100000, strict: true });
      const activeHandoffs = (parentHandoffsRes.handoffs || [])
        .filter((h) => h.status_code === 0 || h.status_code === 1)
        .reverse();
      if (parentHandoffsRes.truncated) throw new Error('incomplete handoff list. cannot copy all active work.');
      const parentContexts = (await this._collectContexts({ includeArchived: false, maxItems: Infinity, strict: true })).items.reverse();
      const copiedSlots = new Set(parentContexts.map(c => c.slot));
      for (const job of activeHandoffs) {
        for (const slot of job.ctx_slots) {
          if (!/^records\/handoffs\/[a-f0-9]{64}$/.test(slot) || copiedSlots.has(slot)) continue;
          const original = await this.getContext(slot);
          if (!original || !slot.endsWith('/' + original.sha256)) throw new Error('missing original markdown for an active handoff');
          copiedSlots.add(slot);
          parentContexts.push(original);
        }
      }
      const chatMarker = parentContexts.find(c => c.slot === CHAT_SESSION_SLOT) || await retryRead(() => this.getContext(CHAT_SESSION_SLOT));
      const activeChatGen = chatMarker?.body ? sha256Hex(chatMarker.body) : 'initial';
      const activeChatHeadSlot = `chat/sync/v1/${activeChatGen}/head`;
      if (!copiedSlots.has(activeChatHeadSlot)) {
        const activeChatHead = await retryRead(() => this.getContext(activeChatHeadSlot));
        if (activeChatHead && !activeChatHead.locked && activeChatHead.body) {
          let headBody = activeChatHead.body;
          try {
            const parsedHead = JSON.parse(activeChatHead.body);
            if (parsedHead && typeof parsedHead === 'object' && parsedHead.prev && !parsedHead.prev_circle) {
              parsedHead.prev_circle = parentCircle;
              headBody = JSON.stringify(parsedHead);
            }
          } catch (err) {
            if (!(err instanceof SyntaxError)) throw err;
          }
          copiedSlots.add(activeChatHeadSlot);
          parentContexts.push({ ...activeChatHead, body: headBody });
        }
      }
      const cidMap = new Map();
      const migratedContextChecks = [];
      let migratedContexts = 0;
      for (const c of parentContexts) {
        let migratedBody = c.body;
        if (c.slot === AGENTS_PLAYBOOK_SLOT && typeof migratedBody === 'string') {
          migratedBody = migratedBody.replace(
            new RegExp(`(- [Cc]ircle ID: )${parentCircle}`),
            `$1${nextId}`
          );
        }
        const r = await childClient.putContext({
          slot: c.slot,
          title: c.title,
          summary: c.summary,
          body: migratedBody,
          tags: c.tags,
          agent: c.agent,
          pin: c.pinned,
          archive: c.archived,
          expectedRev: 0
        });
        cidMap.set(c.cid, r.cid);
        migratedContextChecks.push({ slot: c.slot, expectedSha: sha256Hex(migratedBody) });
        migratedContexts += 1;
      }

      const parentSecrets = (await this._collectSecrets({ includeArchived: false, kind: 'all', maxItems: Infinity, strict: true })).items.reverse();
      let migratedSecrets = 0;
      const migratedSecretChecks = [];
      for (const sm of parentSecrets) {
        const full = await this.getSecret(sm.sid, { callerRole: 'owner' });
        if (!full) throw new Error(`missing secret #${sm.sid} during rollover`);
        await childClient.putSecret({
          name: full.name,
          kind: full.kind,
          policy: full.policy,
          value: full.value,
          env: full.env,
          description: full.description,
          tags: full.tags,
          chain: full.chain,
          address: full.address,
          rpcUrl: full.rpc_url,
          extra: full.extra,
          expectedRev: 0
        });
        migratedSecretChecks.push(full);
        migratedSecrets += 1;
      }

      let migratedHandoffs = 0;
      const migratedHandoffChecks = [];
      for (const h of activeHandoffs) {
        const fullH = await this.getHandoff(h.hid, true, true);
        if (!fullH) throw new Error(`missing handoff #${h.hid} during rollover`);
        const imported = await childClient.importHandoff({
          statusCode: fullH.status_code,
          priorityCode: fullH.priority_code,
          ctxCid: cidMap.get(fullH.ctx_cid) || 0,
          leaseUntil: fullH.lease_until,
          author: fullH.author,
          claimer: fullH.claimer,
          fromAgent: fullH.from_agent,
          toAgent: fullH.to_agent,
          title: fullH.title,
          summary: fullH.summary,
          body: fullH.body,
          nextSteps: fullH.next_steps,
          refs: fullH.refs,
          ctxSlots: fullH.ctx_slots,
          isPrivate: Boolean(fullH.private),
          createdAt: fullH.created_at
        });
        for (const n of (fullH.timeline || [])) {
          await childClient._writeHandoffNote(imported.hid, n, n);
        }
        migratedHandoffChecks.push({ childHid: imported.hid, expected: fullH });
        migratedHandoffs += 1;
      }

      const childMeta = await retryRead(() => this.rpc.viewJson(nextId, 'get_meta', [], this.signer));
      if (!childMeta?.initialized || childMeta.owner !== this.signer.address || childMeta.prev_circle !== parentCircle) {
        throw new Error('child circle metadata parity check failed before sealing parent');
      }
      if (Number(childMeta.indexed_members || 0) < roster.members.length) {
        throw new Error(`child member parity failed (${childMeta.indexed_members} < ${roster.members.length})`);
      }
      const ownerCheckQuery = ownerHandle || this.signer.address;
      const ownerChildVault = await retryRead(() => this.rpc.viewJson(nextId, 'get_vault', [ownerCheckQuery], this.signer));
      if (ownerHasVault && (!ownerChildVault?.exists || openVaultV2(ownerChildVault.vault, password).address !== this.signer.address)) {
        throw new Error('child owner vault verification failed before sealing parent');
      }
      const childEk = await retryRead(() => this.rpc.viewJson(nextId, 'get_epoch_keys', [this.signer.address], this.signer));
      if (!childEk?.pw_wraps?.length) {
        throw new Error('child password wrap missing before sealing parent');
      }
      unwrapEpochWithPassword(childEk.pw_wraps[0].wrap, password, nextId, childEk.salt, 1);
      if (expectedParentWrap) {
        let verifiedWrap = '';
        const childMetaDec = decryptJsonE2E3(childMeta.enc_meta, childClient.keysByEpoch, (ep) => recordAad(nextId, ep, 'meta')).data;
        verifiedWrap = childMetaDec?.parent_owner_wrap || '';
        if (!verifiedWrap && overflowParentWrap) {
          const histRec = await childClient.getContext(histSlot);
          verifiedWrap = histRec?.body ? JSON.parse(histRec.body)?.parent_owner_wrap || '' : '';
        }
        const pKeyVerify = ownerVaultKey(this.signer, nextId, 1, 'parent_keys');
        try {
          const pCheck = verifiedWrap ? decryptJsonE2E3(verifiedWrap, new Map([[1, pKeyVerify]]), recordAad(nextId, 1, 'owner_parent_keys_v2', parentCircle)).data : null;
          if (!pCheck || pCheck.circle !== parentCircle || !pCheck.keys?.[String(meta.key_epoch || 1)]) {
            throw new Error('child parent-history key capsule verification failed before sealing parent');
          }
        } finally { pKeyVerify.fill(0); }
      }

      for (const c of migratedContextChecks) {
        const cc = await childClient.getContext(c.slot);
        if (!cc || cc.sha256 !== c.expectedSha) {
          throw new Error(`child context parity mismatch for slot "${c.slot}" before sealing parent`);
        }
      }
      for (const s of migratedSecretChecks) {
        const cs = await childClient.getSecret(s.name, { callerRole: 'owner' });
        if (!cs || cs.kind !== s.kind || cs.policy !== s.policy || cs.address !== s.address || cs.value !== s.value) {
          throw new Error(`child secret parity mismatch for "${s.name}" before sealing parent`);
        }
      }
      for (const check of migratedHandoffChecks) {
        const ch = await childClient.getHandoff(check.childHid, true, true);
        if (!ch || ch.status !== check.expected.status || ch.claimer !== check.expected.claimer || ch.lease_until !== check.expected.lease_until || ch.timeline.length !== check.expected.timeline.length ||
          ch.timeline.some((n, i) => n.kind !== check.expected.timeline[i].kind || n.body !== check.expected.timeline[i].body ||
            n.agent !== check.expected.timeline[i].agent || (check.expected.timeline[i].created_at && n.created_at !== check.expected.timeline[i].created_at))) {
          throw new Error(`child handoff parity mismatch for hid #${check.childHid} before sealing parent`);
        }
      }

      migratedCounts.members = roster.members.length;
      migratedCounts.contexts = migratedContexts;
      migratedCounts.handoffs = migratedHandoffs;
      migratedCounts.secrets = migratedSecrets;

      let sealRes = null;
      let sealErr = null;
      sealAttempted = true;
      try {
        sealRes = await this.signer.circleCall(parentCircle, 'seal_next', [nextId, snapSeq]);
      } catch (err) {
        sealErr = err;
      }
      if (!sealRes?.ok) {
        let afterSeal = null;
        let afterSealErr = null;
        try {
          afterSeal = await retryRead(() => this.rpc.viewJson(parentCircle, 'get_meta', [], this.signer));
        } catch (err) {
          afterSealErr = err;
        }
        if (afterSeal?.archived && afterSeal.next_circle === nextId) {
          sealedToChild = nextId;
          lockedParent = false;
        } else if (afterSeal?.archived) {
          lockedParent = false;
          throw new Error(`parent ${parentCircle} was already sealed to ${afterSeal.next_circle} instead of ${nextId}`);
        } else {
          if (sealErr) throw sealErr;
          if (!afterSeal && afterSealErr) throw afterSealErr;
          const errText = String(sealRes?.receipt_error || sealRes?.tx_error || '');
          if (/232/.test(errText)) {
            throw new Error('rollover aborted: source state changed before seal (stale revision, WASM 232)');
          }
          assertOk(sealRes, 'seal_next');
        }
      } else {
        sealedToChild = nextId;
        lockedParent = false;
      }

      this.circleId = nextId;
      this.privacyClass = 'public';
      this.circleModes = { privacy_class: 'public', browser_mode: 'gateway_allowed', resource_mode: 'public_resources' };
      this.keyEpoch = 1;
      this.keysByEpoch = new Map([[1, bundle.encKey]]);

      if (!origReadOnly) {
        const actRes = await this._setReadOnlyWithRecovery(nextId, false, 'child.set_read_only(0)', 3);
        if (!actRes.ok) {
          throw new Error(
            `rollover sealed parent ${parentCircle} to ${nextId}, but activating child failed (${actRes.error?.message || actRes.error}). ` +
            `Recovery: run "octra set-read-only off --circle ${nextId} --rpc <original-rpc>"`
          );
        }
      }

      return {
        ok: true,
        prev_circle: parentCircle,
        next_circle: nextId,
        migrated_members: roster.members.length,
        migrated_contexts: migratedContexts,
        migrated_handoffs: migratedHandoffs,
        migrated_secrets: migratedSecrets
      };
    } catch (err) {
      let curParent = null;
      let parentReadErr = null;
      if ((sealAttempted || lockedParent) && !sealedToChild) {
        try {
          curParent = await retryRead(() => this.rpc.viewJson(parentCircle, 'get_meta', [], this.signer));
        } catch (readErr) {
          parentReadErr = readErr;
        }
      }
      if (sealAttempted && !sealedToChild) {
        if (curParent?.archived && spawnedChild && curParent.next_circle === spawnedChild) {
          this.circleId = spawnedChild;
          this.keyEpoch = 1;
          if (childBundle) this.keysByEpoch = new Map([[1, childBundle.encKey]]);
          if (!origReadOnly) {
            const actRes = await this._setReadOnlyWithRecovery(spawnedChild, false, 'child.set_read_only(0)', 3);
            if (!actRes.ok) {
              throw new Error(
                `rollover sealed parent ${parentCircle} to ${spawnedChild}, but activating child failed (${actRes.error?.message || actRes.error}). ` +
                `Recovery: run "octra set-read-only off --circle ${spawnedChild} --rpc <original-rpc>"`
              );
            }
          }
          return {
            ok: true,
            prev_circle: parentCircle,
            next_circle: spawnedChild,
            migrated_members: migratedCounts.members,
            migrated_contexts: migratedCounts.contexts,
            migrated_handoffs: migratedCounts.handoffs,
            migrated_secrets: migratedCounts.secrets
          };
        }
        if (curParent?.archived) {
          throw new Error(`parent ${parentCircle} was already sealed to ${curParent.next_circle} instead of ${spawnedChild}`);
        }
        if (!curParent && spawnedChild) {
          const readNote = parentReadErr ? ` (${parentReadErr.message || parentReadErr})` : '';
          throw new Error(
            `${err.message || err}. Could not confirm whether parent ${parentCircle} sealed to ${spawnedChild}${readNote}. ` +
            `Recovery: if sealed to ${spawnedChild}, run "octra set-read-only off --circle ${spawnedChild} --rpc <original-rpc>"`
          );
        }
      }
      if (lockedParent && !sealedToChild && !origReadOnly) {
        const stillLocked = curParent?.archived ? false : (curParent?.read_only === false ? false : true);
        if (stillLocked) {
          const unlockRes = await this._setReadOnlyWithRecovery(parentCircle, false, 'parent.set_read_only(0)', 3);
          if (!unlockRes.ok) {
            throw new Error(
              `${err.message || err}. Failed to restore parent ${parentCircle} read_only=false ` +
              `(${unlockRes.error?.message || unlockRes.error}). Recovery: run "octra set-read-only off --circle ${parentCircle} --rpc <original-rpc>"`
            );
          }
        }
      }
      throw err;
    }
  }

  _secretKeysMap() {
    const map = new Map();
    for (const [ep, key] of this.keysByEpoch.entries()) {
      map.set(ep, deriveSecretSubkey(key, this.circleId, ep));
    }
    return map;
  }

  async _requireVaultOwner() {
    const meta = await this.rpc.viewJson(this.circleId, 'get_meta', [], this.signer);
    if (!meta?.owner || meta.owner !== this.signer?.address) throw new Error('only the Circle owner can manage the vault');
  }

  _openOwnerRecord(raw, purpose) {
    const value = purpose === 'meta' ? raw.meta_payload : raw.secret_payload;
    const epoch = parseE2E3(value)?.epoch;
    if (!epoch || !this.keysByEpoch.has(epoch)) throw new Error('unknown vault epoch');
    const key = ownerVaultKey(this.signer, this.circleId, epoch, purpose);
    const scope = [raw.sec_tag, raw.kind, raw.policy, raw.rev].join(':');
    try {
      return decryptJsonE2E3(value, new Map([[epoch, key]]), recordAad(this.circleId, epoch, 'owner_' + purpose + '_v2', scope));
    } catch {
      throw new Error('vault record uses legacy or unverified format. open with --legacy-recovery using the owner wallet');
    } finally { key.fill(0); }
  }

  _decryptSecretMeta(raw, legacy = false) {
    if (!raw) return null;
    const dec = legacy
      ? decryptJsonE2E3(raw.meta_payload, this.keysByEpoch, ep => recordAad(this.circleId, ep, 'sec_meta', raw.sec_tag))
      : this._openOwnerRecord(raw, 'meta');
    const m = dec.data || {};
    if (!m.name || computeSecretTag(this.slotKey, m.name) !== raw.sec_tag) throw new Error('vault name mismatch');
    if (!SECRET_KINDS[raw.kind] || !SECRET_POLICIES[raw.policy] || (raw.kind === 2 && raw.policy !== 0)) {
      throw new Error('invalid vault policy');
    }
    return {
      sid: raw.sid,
      rev: raw.rev,
      name: m.name || raw.sec_tag,
      sec_tag: raw.sec_tag,
      kind: SECRET_KINDS[raw.kind] || String(raw.kind),
      kind_code: raw.kind,
      policy: SECRET_POLICIES[raw.policy] || String(raw.policy),
      policy_code: raw.policy,
      archived: Boolean(raw.archived),
      description: m.description || '',
      tags: Array.isArray(m.tags) ? m.tags : [],
      chain: m.chain || '',
      address: m.address || '',
      rpc_url: m.rpc_url || '',
      has_signer: m.has_signer !== undefined ? Boolean(m.has_signer) : null,
      env_keys: Array.isArray(m.env_keys) ? m.env_keys : [],
      created: raw.created,
      updated: raw.updated,
      updated_at: m.updated_at || '',
      author: raw.author,
      last_editor: raw.last_editor,
      key_epoch: dec.epoch
    };
  }

  async putSecret({
    name,
    kind = 'secret',
    policy = 'owner-only',
    value = '',
    env = null,
    description = '',
    tags = [],
    chain = '',
    address = '',
    rpcUrl = '',
    extra = null,
    expectedRev = null,
    archive = false
  }) {
    const normName = normalizeSlotName(name);
    const kindCode = parseSecretKind(kind);
    if (kindCode === 2 && this._isPrimaryWalletAlias(normName) && !archive && (expectedRev === 0 || expectedRev === -1)) {
      throw new Error('this name identifies the primary octra wallet. choose a different wallet name.');
    }
    if (kindCode < 0) throw new Error('secret kind required (secret, env, wallet, ssh_key)');
    const policyCode = kindCode === 2 ? 0 : parseSecretPolicy(policy);
    const secTag = computeSecretTag(this.slotKey, normName);
    this._requireActiveKey();
    await this._requireVaultOwner();

    let chainInfo = null;
    if (kindCode === 2) {
      chainInfo = normalizeChain(chain);
      if (!chainInfo.validateAddress(address)) {
        throw new Error(`invalid ${chainInfo.id} wallet address: ${address}`);
      }
    }

    let useRev = expectedRev;
    if (useRev !== 0) {
      const cur = await this.rpc.viewJson(this.circleId, 'get_secret', [secTag], this.signer);
      if (cur && (cur.sec_tag !== secTag || cur.kind !== kindCode)) throw new Error('vault record has a different kind');
      if (useRev == null || useRev === -1) useRev = cur ? Number(cur.rev) : 0;
    }
    if (!Number.isSafeInteger(useRev) || useRev < 0 || useRev >= 0xffffffff) throw new Error('invalid vault revision');

    const envObj = env && typeof env === 'object' ? env : null;
    const metaDoc = {
      name: normName,
      description: String(description || ''),
      tags: Array.isArray(tags) ? tags.filter(Boolean) : String(tags || '').split(',').map((s) => s.trim()).filter(Boolean),
      chain: chainInfo ? chainInfo.id : String(chain || ''),
      address: String(address || ''),
      rpc_url: String(rpcUrl || (chainInfo ? chainInfo.default_rpc : '')),
      has_signer: kindCode === 2 ? Boolean(String(value ?? '').trim()) : false,
      env_keys: envObj ? Object.keys(envObj) : [],
      updated_at: new Date().toISOString()
    };
    const secretDoc = {
      value: String(value ?? ''),
      env: envObj,
      extra: extra || null,
      updated_at: metaDoc.updated_at
    };

    const seal = (purpose, data) => {
      const key = ownerVaultKey(this.signer, this.circleId, this.keyEpoch, purpose);
      const scope = [secTag, kindCode, policyCode, useRev + 1].join(':');
      try {
        return encryptJsonE2E3(key, this.keyEpoch, data, recordAad(this.circleId, this.keyEpoch, 'owner_' + purpose + '_v2', scope));
      } finally { key.fill(0); }
    };
    const metaPl = seal('meta', metaDoc);
    const secPl = seal('value', { ...secretDoc, meta_hash: sha256Hex(metaPl) });
    const flags = archive ? 1 : 0;
    const res = assertOk(
      await this.signer.circleCall(this.circleId, 'put_secret', [secTag, Number(useRev), kindCode, policyCode, flags, metaPl, secPl, 2]),
      'put_secret'
    );
    const sid = Number(receiptRet(res, 'SecretPut').toString().split(':')[0] || 0);
    return {
      ok: true,
      sid,
      rev: Number(useRev) >= 0 ? Number(useRev) + 1 : null,
      name: normName,
      kind: SECRET_KINDS[kindCode],
      policy: SECRET_POLICIES[policyCode],
      chain: metaDoc.chain || undefined,
      address: metaDoc.address || undefined,
      tx_hash: res.tx_hash,
      epoch: res.epoch
    };
  }

  async _collectSecrets({ includeArchived = false, kind = 'all', maxItems = Infinity, strict = false } = {}) {
    const kindCode = parseSecretKind(kind);
    const items = [];
    const seenIds = new Set();
    let cursor = 0;
    let total = 0;
    let legacyTruncated = false;

    while (items.length < maxItems) {
      const res = await retryRead(() => this.rpc.viewJson(
        this.circleId,
        'get_secrets',
        [1, 50, includeArchived ? 1 : 0, kindCode, cursor],
        this.signer
      ));
      total = Number(res?.total || total);
      const batch = Array.isArray(res?.secrets) ? res.secrets : [];
      for (const raw of batch) {
        if (seenIds.has(raw.sid)) continue;
        seenIds.add(raw.sid);
        try {
          items.push(this._decryptSecretMeta(raw));
        } catch (err) {
          if (strict) throw err;
          items.push({ sid: raw.sid, rev: raw.rev, sec_tag: raw.sec_tag, locked: true,
            name: '#' + raw.sid, kind: raw.kind === 2 ? 'wallet' : 'secret', policy: 'locked',
            has_signer: false, error: err.message });
        }
      }
      const nextCur = Number(res?.next_cursor || 0);
      if (Boolean(res?.truncated) && !nextCur) {
        legacyTruncated = true;
        break;
      }
      if (!nextCur || (cursor > 0 && nextCur >= cursor)) break;
      cursor = nextCur;
    }

    if (legacyTruncated && total > 0) {
      for (let sid = total; sid >= 1 && items.length < maxItems; sid--) {
        if (seenIds.has(sid)) continue;
        const raw = await retryRead(() => this.rpc.viewJson(this.circleId, 'get_secret', [String(sid)], this.signer));
        if (!raw) continue;
        if (!includeArchived && raw.archived) continue;
        if (kindCode >= 0 && raw.kind !== kindCode) continue;
        seenIds.add(raw.sid);
        try {
          items.push(this._decryptSecretMeta(raw));
        } catch (err) {
          if (strict) throw err;
          items.push({ sid: raw.sid, rev: raw.rev, sec_tag: raw.sec_tag, locked: true,
            name: '#' + raw.sid, kind: raw.kind === 2 ? 'wallet' : 'secret', policy: 'locked',
            has_signer: false, error: err.message });
        }
      }
    }

    return { total, items };
  }

  async listSecrets({ page = 1, limit = 30, includeArchived = false, kind = 'all' } = {}) {
    const p = Math.max(1, Number(page || 1));
    const lim = Math.max(1, Number(limit || 30));
    const start = (p - 1) * lim;
    const { total, items } = await this._collectSecrets({ includeArchived, kind, maxItems: start + lim + 1 });
    return { total, page: p, limit: lim, truncated: items.length > start + lim, secrets: items.slice(start, start + lim) };
  }

  async _fetchRawSecret(nameOrSid) {
    if (typeof nameOrSid === 'number') {
      const record = await this.rpc.viewJson(this.circleId, 'get_secret', [String(nameOrSid)], this.signer);
      if (record && record.sid !== nameOrSid) throw new Error('vault id mismatch');
      return record;
    }
    const str = String(nameOrSid ?? '').trim();
    if (!str) return null;
    const tag = computeSecretTag(this.slotKey, str);
    const raw = await this.rpc.viewJson(this.circleId, 'get_secret', [tag], this.signer);
    if (raw && raw.sec_tag !== tag) throw new Error('vault record mismatch');
    if (!raw && /^\d+$/.test(str)) return this._fetchRawSecret(Number(str));
    return raw;
  }

  async getSecret(nameOrSid, { callerRole = 'owner' } = {}) {
    const raw = await this._fetchRawSecret(nameOrSid);
    if (!raw) return null;
    if (!['owner', 'env', 'agent'].includes(callerRole)) throw new Error('access denied: invalid vault role');
    const meta = this._decryptSecretMeta(raw);
    if (callerRole !== 'owner' && (meta.kind === 'wallet' || meta.archived)) throw new Error('access denied: protected record');
    if (callerRole === 'agent' && meta.policy !== 'agent-readable') {
      throw new Error(`access denied: secret "${meta.name}" has policy "${meta.policy}" (only "agent-readable" secrets can be read directly by agents)`);
    }
    if (callerRole === 'env' && meta.policy === 'owner-only') {
      throw new Error(`access denied: secret "${meta.name}" has policy "owner-only"`);
    }
    const decVal = this._openOwnerRecord(raw, 'value');
    if (decVal.epoch !== meta.key_epoch || decVal.data?.meta_hash !== sha256Hex(raw.meta_payload)) {
      throw new Error('vault metadata mismatch');
    }
    return { ...meta, value: decVal.data.value ?? '', env: decVal.data.env ?? null, extra: decVal.data.extra ?? null };
  }

  async recoverLegacySecret(nameOrSid) {
    await this._requireVaultOwner();
    const raw = await this._fetchRawSecret(nameOrSid);
    if (!raw) return null;
    const meta = this._decryptSecretMeta(raw, true);
    const secKeys = this._secretKeysMap();
    const decVal = decryptJsonE2E3(
      raw.secret_payload,
      secKeys,
      (ep) => recordAad(this.circleId, ep, 'sec_val', `${raw.sec_tag}:${raw.policy}`)
    );
    return {
      ...meta,
      legacy: true,
      warning: 'legacy vault format record. verify and re-save under the current owner vault format.',
      value: decVal.data?.value ?? '',
      env: decVal.data?.env ?? null,
      extra: decVal.data?.extra ?? null
    };
  }

  primaryOctraWalletMeta() {
    const isDevnet = this.network === 'devnet';
    return {
      sid: 0,
      name: 'octra',
      chain: isDevnet ? 'octra-devnet' : 'octra',
      address: this.signer.address,
      rpc_url: this.rpcUrl,
      has_signer: true,
      is_primary: true,
      description: 'Primary Octra Circle operating wallet (encrypted in onchain V2: vault)',
      tags: ['primary', 'octra'],
      policy: 'owner-only',
      updated: 0
    };
  }

  _isPrimaryWalletAlias(name) {
    return isPrimaryWalletAlias(name);
  }

  async resolveRecipientAddress(target, chainFamily = 'octra', { ensRpcUrl = '', snsRpcUrl = '' } = {}) {
    const raw = String(target || '').trim();
    if (!raw) throw new Error('recipient address or label required');
    if (chainFamily === 'octra' && CIRCLE_RE.test(raw)) return { address: raw, resolved_from: 'address' };
    if (chainFamily === 'evm' && /^0x[0-9a-fA-F]{40}$/.test(raw)) return { address: raw, resolved_from: 'address' };
    if (chainFamily === 'solana' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) return { address: raw, resolved_from: 'address' };

    const walList = await this.listWallets();
    const byName = walList.wallets.find((w) => !w.locked && w.name.toLowerCase() === raw.toLowerCase() && normalizeChain(w.chain).family === chainFamily);
    if (byName) return { address: byName.address, resolved_from: `wallet:${byName.name}` };

    const low = raw.toLowerCase();
    if (low.endsWith('.eth')) {
      if (chainFamily !== 'evm') throw new Error('ENS (.eth) names are only supported for EVM wallets');
      if (!isEnsName(raw)) throw new Error(`invalid ENS name: "${raw}"`);
      return resolveEnsName(raw, { rpcUrl: ensRpcUrl });
    }
    if (low.endsWith('.sol')) {
      if (chainFamily !== 'solana') throw new Error('SNS (.sol) names are only supported for solana wallets');
      if (!isSnsName(raw)) throw new Error(`invalid .sol domain: "${raw}"`);
      return resolveSnsName(raw, { rpcUrl: snsRpcUrl });
    }
    if (raw.includes('.')) {
      throw new Error(validateRecipientSyntax(raw, chainFamily));
    }

    if (chainFamily === 'octra') {
      if (this._isPrimaryWalletAlias(raw)) return { address: this.signer.address, resolved_from: 'wallet:octra' };
      try {
        const v = await this.rpc.viewJson(this.circleId, 'get_vault', [raw], this.signer);
        if (v?.exists && CIRCLE_RE.test(v.addr || '')) {
          return { address: v.addr, resolved_from: `member:${v.handle || raw}` };
        }
      } catch (err) {
        void err;
      }
    }

    const hint = chainFamily === 'evm'
      ? 'valid 0x address, ENS (.eth) name, or stored EVM wallet name'
      : chainFamily === 'solana'
        ? 'valid Solana address, SNS (.sol) domain, or stored Solana wallet name'
        : 'valid oct... address, stored wallet name, or member handle';
    throw new Error(`could not resolve ${chainFamily} recipient "${raw}" (provide a ${hint})`);
  }

  async listWallets() {
    const res = await this.listSecrets({ kind: 'wallet', includeArchived: false, limit: Number.MAX_SAFE_INTEGER });
    return {
      total: res.secrets.length,
      primary_wallet: this.primaryOctraWalletMeta(),
      wallets: res.secrets.map((w) => ({
        ...(w.locked ? { locked: true, error: w.error } : {}),
        sid: w.sid,
        name: w.name,
        chain: w.chain,
        address: w.address,
        rpc_url: w.rpc_url,
        has_signer: w.has_signer,
        description: w.description,
        tags: w.tags,
        policy: w.policy,
        updated: w.updated
      }))
    };
  }

  async createWallet({ name, chain, description = '', rpcUrl = '', tags = [], overwrite = false }) {
    const gen = generateExternalWallet(chain);
    const res = await this.putSecret({
      name,
      kind: 'wallet',
      policy: 'owner-only',
      chain: gen.chain,
      address: gen.address,
      rpcUrl: rpcUrl || gen.rpc_url,
      value: JSON.stringify(gen.secret),
      description: description || `${gen.chain} generated wallet`,
      tags,
      expectedRev: overwrite ? -1 : 0
    });
    return { ...res, has_signer: true, rpc_url: rpcUrl || gen.rpc_url };
  }

  async importWallet({ name, chain, secretInput, description = '', rpcUrl = '', tags = [], overwrite = false }) {
    const imp = importExternalWallet({ chain, secretInput, rpcUrl });
    const res = await this.putSecret({
      name,
      kind: 'wallet',
      policy: 'owner-only',
      chain: imp.chain,
      address: imp.address,
      rpcUrl: imp.rpc_url,
      value: JSON.stringify(imp.secret),
      description: description || `${imp.chain} imported wallet`,
      tags,
      expectedRev: overwrite ? -1 : 0
    });
    return { ...res, has_signer: true, rpc_url: imp.rpc_url };
  }

  async addWatchWallet({ name, chain, address, description = '', rpcUrl = '', tags = [], overwrite = false }) {
    const ch = normalizeChain(chain);
    const res = await this.putSecret({
      name,
      kind: 'wallet',
      policy: 'owner-only',
      chain: ch.id,
      address,
      rpcUrl: rpcUrl || ch.default_rpc,
      value: '',
      description: description || `${ch.id} watch-only wallet`,
      tags,
      expectedRev: overwrite ? -1 : 0
    });
    return { ...res, has_signer: false, rpc_url: rpcUrl || ch.default_rpc };
  }

  async getWalletBalance(nameOrSid) {
    const raw = await this._fetchRawSecret(nameOrSid);
    if (!raw || raw.kind !== 2) {
      if (this._isPrimaryWalletAlias(nameOrSid)) {
        const pm = this.primaryOctraWalletMeta();
        const bal = await fetchExternalBalance({ chain: pm.chain, address: pm.address, rpcUrl: pm.rpc_url, octraRpc: this.rpc });
        return { name: pm.name, is_primary: true, has_signer: true, ...bal };
      }
      throw new Error(`wallet "${nameOrSid}" not found`);
    }
    const meta = this._decryptSecretMeta(raw);
    const sameOctraRpc = normalizeChain(meta.chain).family === 'octra' && meta.rpc_url === this.rpcUrl;
    const bal = await fetchExternalBalance({ chain: meta.chain, address: meta.address, rpcUrl: meta.rpc_url, octraRpc: sameOctraRpc ? this.rpc : null });
    return { name: meta.name, has_signer: meta.has_signer, ...bal };
  }

  async getWalletTokens(nameOrSid, tokenAddresses = []) {
    const raw = await this._fetchRawSecret(nameOrSid);
    if (!raw || raw.kind !== 2) throw new Error(`wallet "${nameOrSid}" not found`);
    const meta = this._decryptSecretMeta(raw);
    const res = await fetchExternalTokens({
      chain: meta.chain,
      address: meta.address,
      rpcUrl: meta.rpc_url,
      tokenAddresses
    });
    return { name: meta.name, ...res };
  }

  async getWalletHistory(nameOrSid = 'octra', { limit = 10 } = {}) {
    const raw = await this._fetchRawSecret(nameOrSid);
    let meta;
    let isPrimary = false;
    if (!raw || raw.kind !== 2) {
      if (this._isPrimaryWalletAlias(nameOrSid)) {
        meta = this.primaryOctraWalletMeta();
        isPrimary = true;
      } else {
        throw new Error(`wallet "${nameOrSid}" not found`);
      }
    } else {
      meta = this._decryptSecretMeta(raw);
    }
    const ch = normalizeChain(meta.chain);
    let etherscanApiKey = '';
    if (ch.family === 'evm' && !process.env.ETHERSCAN_API_KEY) {
      try {
        const sec = await this.getSecret('etherscan_api_key', { callerRole: 'owner' });
        if (sec?.value) etherscanApiKey = String(sec.value).trim();
      } catch (err) {
        if (/corrupt|tamper|wrong cloud password|auth tag/i.test(String(err?.message || ''))) {
          throw err;
        }
      }
    }
    const sameOctraRpc = ch.family === 'octra' && (isPrimary || meta.rpc_url === this.rpcUrl);
    const res = await fetchExternalTxHistory({
      chain: meta.chain,
      address: meta.address,
      rpcUrl: meta.rpc_url,
      octraRpc: sameOctraRpc ? this.rpc : null,
      limit,
      etherscanApiKey
    });
    return { name: meta.name, is_primary: isPrimary, has_signer: meta.has_signer !== false, ...res };
  }

  async callChain({ chain = '', wallet = '', rpcUrl = '', method, params = [], agent = false }) {
    if (agent && rpcUrl) throw new Error('only the owner can set an RPC endpoint');
    let useChain = chain;
    let useRpc = rpcUrl;
    if (wallet) {
      const raw = await this._fetchRawSecret(wallet);
      if (raw && raw.kind === 2) {
        const meta = this._decryptSecretMeta(raw);
        if (agent && useChain && normalizeChain(useChain).id !== meta.chain) throw new Error('wallet network mismatch');
        useChain = useChain || meta.chain;
        useRpc = useRpc || meta.rpc_url;
      } else if (this._isPrimaryWalletAlias(wallet)) {
        const pm = this.primaryOctraWalletMeta();
        if (agent && useChain && normalizeChain(useChain).id !== pm.chain) throw new Error('wallet network mismatch');
        useChain = useChain || pm.chain;
        useRpc = useRpc || pm.rpc_url;
      } else {
        throw new Error(`wallet "${wallet}" not found`);
      }
    }
    return executeReadOnlyChainCall({ chain: useChain, rpcUrl: useRpc, method, params });
  }

  async prepareWalletTx({ name = 'octra', to = '', amount = '', data = '0x', txB64 = '', method = '', params = [], maxFeeGwei = null, maxPriorityGwei = null, gasLimit = null, recipientResolved = '' }) {
    let meta = null;
    let isPrimary = false;
    const full = await this.getSecret(name, { callerRole: 'owner' }).catch(() => null);
    if (full && full.kind === 'wallet') {
      if (!String(full.value || '').trim()) {
        throw new Error(`wallet "${full.name}" is watch-only (no private key stored, import a key first)`);
      }
      meta = full;
    } else if (this._isPrimaryWalletAlias(name)) {
      meta = this.primaryOctraWalletMeta();
      isPrimary = true;
    } else {
      throw new Error(`wallet "${name}" not found`);
    }

    const ch = normalizeChain(meta.chain);
    let resolvedTo = to;
    let resolvedFrom = '';
    if (to && !txB64) {
      const res = await this.resolveRecipientAddress(to, ch.family);
      resolvedTo = res.address;
      resolvedFrom = res.resolved_from;
    }

    const prepared = await prepareChainTxProposal({
      walletMeta: meta,
      to: resolvedTo,
      amount,
      data,
      txB64,
      method,
      params,
      maxFeeGwei,
      maxPriorityGwei,
      gasLimit,
      octraRpc: (isPrimary || (ch.family === 'octra' && meta.rpc_url === this.rpcUrl)) ? this.rpc : null
    });
    if (recipientResolved) {
      prepared.recipient_resolved = recipientResolved;
    } else if (resolvedFrom && resolvedFrom !== 'address') {
      prepared.recipient_resolved = `${to} -> ${resolvedTo} (${resolvedFrom})`;
    }
    return {
      wallet: meta.name,
      is_primary: isPrimary,
      chain: meta.chain,
      address: meta.address,
      prepared
    };
  }

  async executePreparedWalletTx(name, prepared) {
    const full = await this.getSecret(name, { callerRole: 'owner' }).catch(() => null);
    if (full && full.kind === 'wallet') {
      if (!String(full.value || '').trim()) throw new Error(`wallet "${full.name}" is watch-only`);
      return signAndBroadcastChainTx({ walletSecretValue: full.value, prepared });
    }
    if (this._isPrimaryWalletAlias(name)) {
      return signAndBroadcastChainTx({ walletSecretValue: '', prepared, octraSigner: this.signer });
    }
    throw new Error(`wallet "${name}" not found`);
  }

  async signWalletMessage(name, message) {
    const full = await this.getSecret(name, { callerRole: 'owner' }).catch(() => null);
    if (full && full.kind === 'wallet') {
      if (!String(full.value || '').trim()) throw new Error(`wallet "${full.name}" is watch-only`);
      return {
        wallet: full.name,
        chain: full.chain,
        ...signExternalMessage({ chain: full.chain, walletSecretValue: full.value, message })
      };
    }
    if (this._isPrimaryWalletAlias(name)) {
      const pm = this.primaryOctraWalletMeta();
      const val = JSON.stringify({ private_key: this.signer.privB64, public_key: this.signer.pubB64 });
      return {
        wallet: pm.name,
        chain: pm.chain,
        ...signExternalMessage({ chain: pm.chain, walletSecretValue: val, message })
      };
    }
    throw new Error(`wallet "${name}" not found`);
  }

  prepareResourceCompute(spec) {
    return validateComputeSpec(spec);
  }

  async executeResourceCompute(spec, options = {}) {
    const norm = validateComputeSpec(spec);
    return runResourceCompute({
      rpc: this.rpc,
      signer: this.signer,
      circleId: norm.circle_id,
      methodName: norm.method_name,
      paramsJson: norm.params_json,
      graphRoot: norm.graph_root,
      modelRoot: norm.model_root,
      programRoot: norm.program_root,
      executorRoot: norm.executor_root,
      unitPrice: norm.unit_price,
      feeCap: norm.fee_cap,
      fuelLimit: norm.fuel_limit,
      guestBytes: norm.guest_bytes,
      memoryBytes: norm.memory_bytes,
      maxOutputBytes: norm.max_output_bytes,
      expectedValidatorSetHash: norm.expected_validator_set_hash,
      validEpochs: options.validEpochs,
      sessionId: options.sessionId,
      sequence: options.sequence,
      pollIntervalMs: options.pollIntervalMs,
      maxPolls: options.maxPolls,
      signal: options.signal,
      onStatus: options.onStatus
    });
  }

  async runModelPrompt(modelConfig, promptText, options = {}) {
    if (!modelConfig || typeof modelConfig !== 'object') {
      throw new Error('no onchain compute model configured');
    }
    const paramsJson = buildModelPromptParams(promptText, modelConfig.params_template || '');
    return this.executeResourceCompute({ ...modelConfig, params_json: paramsJson }, options);
  }

  async withdrawOct(toAddr, amountOct, isRaw = false) {
    if (!CIRCLE_RE.test(toAddr || '')) throw new Error('valid recipient oct... address required');
    const raw = parseOctRaw(amountOct, isRaw);
    if (BigInt(raw) <= 0n) throw new Error('withdraw amount must be greater than zero');
    const res = assertOk(await this.signer.transferOct(toAddr, raw), 'withdraw');
    return { ok: true, to: toAddr, amount_raw: raw, tx_hash: res.tx_hash, epoch: res.epoch };
  }

  async upgradeProgram(wasmPathOrPayload) {
    const res = assertOk(await this.signer.upgradeProgram(this.circleId, wasmPathOrPayload), 'circle_program_update');
    return { ok: true, circle_id: this.circleId, tx_hash: res.tx_hash, epoch: res.epoch };
  }
}
