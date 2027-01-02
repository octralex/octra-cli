import { setTimeout as sleep } from 'node:timers/promises';
import { decryptJsonE2E3, deriveP256FromSeed, encryptJsonE2E3, recordAad, unwrapEpochForMember } from './crypto-e2e.js';
import { CIRCLE_RE, ensure, openVaultV2Async, unwrapEpochWithPasswordAsync } from './crypto-kdf.js';
import { AuthError, CryptoError, errorMessage, ProtocolError, RpcError, ValidationError } from './errors.js';
import { normalizePrivacyClass, Rpc, Signer } from './rpc-core.js';
export * from './agent-names.js';
export const INLINE_CONTEXT_BODY_LIMIT = 14000;
export const MAX_INLINE_CONTEXT_CIPHERTEXT = 24000;
export const STATUS_NAMES = ['open', 'claimed', 'done', 'cancelled'];
export const PRIORITY_NAMES = ['low', 'normal', 'high', 'urgent'];
export const SECRET_KINDS = ['secret', 'env', 'wallet', 'ssh_key'];
export const SECRET_POLICIES = ['owner-only', 'env-only', 'agent-readable'];
export const MODE_FIELDS = ['privacy_class', 'browser_mode', 'resource_mode'];
const SESSION_FIELDS = ['rpcUrl', 'network', 'circleId', 'ownerAddress', 'handle', 'keyEpoch'];
const PRIVACY_FIELDS = ['privacyClass', 'circleModes', 'privacyError'];
const OWNER_MISMATCH = 'Circle owner mismatch. members must supply the verified owner address with --owner';
export const pick = (source, fields) => Object.fromEntries(fields.map(field => [field, source[field]]));
export const texts = (source, fields) => Object.fromEntries(fields.map(field => [field, source[field] || '']));
export const signerWallet = s => ({ address: s.address, public_key: s.pubB64, private_key: s.privB64 });
export const receipt = (res, fields) => ({ ok: true, ...fields, tx_hash: res.tx_hash, epoch: res.epoch });
const isBlank = value => value === undefined || value === null || value === '';
const detail = reason => (reason ? ` (${reason})` : '');
const keyBuffer = key => (typeof key === 'string' ? Buffer.from(key, 'base64') : Buffer.from(key));
const enumParser = (names, min, fallback, label) => raw => {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  if (isBlank(value) || (min < 0 && value === 'all')) return fallback;
  const n = ['string', 'number'].includes(typeof value) ? Number(value) : NaN;
  if (Number.isInteger(n) && n >= min && n < names.length) return n;
  ensure(names.includes(value), `unknown ${label} "${raw}" (expected ${names.join(', ')})`);
  return names.indexOf(value);
};
export const parseSecretKind = enumParser(SECRET_KINDS, -1, -1, 'secret kind');
export const parseSecretPolicy = enumParser(SECRET_POLICIES, 0, 0, 'secret policy');
export const parseStatusName = enumParser(STATUS_NAMES, -1, -1, 'handoff status');
export const parsePriorityName = enumParser(PRIORITY_NAMES, 0, 1, 'priority');
export async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [...items];
  if (!list.length) return [];
  const out = new Array(list.length);
  let [next, failed] = [0, false];
  const run = async () => {
    while (!failed && next < list.length) {
      const i = next++;
      try {
        out[i] = await fn(list[i], i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), list.length) }, run));
  return out;
}
export async function retryRead(read, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await read();
    } catch (err) {
      const stop = [ValidationError, AuthError, CryptoError, ProtocolError].some(T => err instanceof T);
      if (stop || i >= attempts) throw err;
      await sleep(50 * i);
    }
  }
}
export async function collectPages(read, nextCursor) {
  const pages = [];
  let cursor = 0;
  do {
    pages.push(await read(cursor));
    cursor = nextCursor(pages.at(-1), cursor);
  } while (cursor);
  return pages;
}
function formatErrorVal(v) {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch (err) {
      return err?.message || 'unserializable error';
    }
  }
  return String(v);
}
export function assertOk(res, label) {
  if (res?.ok) return res;
  const errData = formatErrorVal(res?.error?.data);
  const relayDown = Number(res?.error?.code) === 110 && /validator relay unavailable/i.test(errData);
  const hint = relayDown ? ' (public RPC validator relay temporarily unavailable, retry in a moment)' : '';
  const reason =
    formatErrorVal(res?.receipt_error) ||
    formatErrorVal(res?.tx_error) ||
    formatErrorVal(res?.error?.message) ||
    formatErrorVal(res?.error ?? res);
  const txNote = res?.tx_hash && !String(reason).includes(res.tx_hash) ? ` (tx_hash: ${res.tx_hash})` : '';
  const err = new RpcError(`${label} failed: ${reason}${txNote}${hint}`);
  const meta = { state: res?.state, tx_hash: res?.tx_hash, receipt_error: res?.receipt_error };
  if (res?.error?.code !== undefined) meta.rpc_code = Number(res.error.code);
  if (errData) meta.rpc_data = errData;
  if (res?.journal_error) meta.journal_error = res.journal_error;
  if (res?.circle_id) meta.circle_id = res.circle_id;
  throw Object.assign(err, meta);
}
export function receiptValue(res, eventName) {
  if (!isBlank(res.receipt_return)) return String(res.receipt_return);
  const events = Array.isArray(res.receipt_events) ? res.receipt_events : [];
  return String(events.find(e => e?.event === eventName)?.values?.[0] ?? '');
}
export function isShardLink(parent, child) {
  const [from, to] = [parent.meta, child.meta];
  if (!from?.archived || from.next_circle !== child.circle || to?.prev_circle !== parent.circle) return false;
  return to.owner === from.owner && Number(to.shard_index) === Number(from.shard_index) + 1;
}
export class ClientBase {
  constructor(opts) {
    const { rpcUrl, network = '', circleId, signer, ownerAddress = '', password = null, circleModes } = opts;
    const rpc = new Rpc(rpcUrl, network);
    const keys = opts.keysByEpoch instanceof Map ? opts.keysByEpoch : Object.entries(opts.keysByEpoch || {});
    Object.assign(this, { rpcUrl, ownerAddress, rpc, network: rpc.network, circleId, password });
    this.signer = signer ? new Signer(rpc, signer.privB64 ? signerWallet(signer) : signer) : null;
    this.keyEpoch = Number(opts.keyEpoch || 1);
    this.keysByEpoch = new Map([...keys].map(([epoch, key]) => [Number(epoch), keyBuffer(key)]));
    this.slotKey = opts.slotKey ? keyBuffer(opts.slotKey) : null;
    this.handle = opts.handle || '';
    const privacyClass = opts.privacyClass ? normalizePrivacyClass(opts.privacyClass) : '';
    const modes = circleModes && typeof circleModes === 'object' ? { ...circleModes } : null;
    const shardChain =
      Array.isArray(opts.shardChain) && opts.shardChain.length ? [...opts.shardChain] : circleId ? [circleId] : [];
    Object.assign(this, { privacyClass, circleModes: modes, privacyError: String(opts.privacyError || ''), shardChain });
  }
  exportSessionState() {
    const keys = [...this.keysByEpoch].map(([epoch, key]) => [epoch, key.toString('base64')]);
    const wallet = this.signer ? signerWallet(this.signer) : null;
    const slotKey = this.slotKey ? this.slotKey.toString('base64') : null;
    const shardChain = Array.isArray(this.shardChain) && this.shardChain.length ? this.shardChain : [this.circleId];
    return {
      ...pick(this, [...SESSION_FIELDS, ...PRIVACY_FIELDS]),
      shardChain,
      wallet,
      slotKey,
      keysByEpoch: Object.fromEntries(keys)
    };
  }
  static fromSessionState(state) {
    return new this({ ...state, signer: state.wallet, password: null });
  }
  static async unlock(opts) {
    const { rpcUrl, network = '', circleId, password = '' } = opts;
    const { vaultV2 = '', handle = '', ownerAddress = '' } = opts;
    ensure(CIRCLE_RE.test(circleId || ''), 'valid circleId required');
    const sealed = !opts.wallet && vaultV2;
    ensure(!sealed || password, 'password required to unlock encrypted vault');
    const signer = sealed ? await openVaultV2Async(vaultV2, password) : opts.wallet;
    const client = new this({ rpcUrl, network, circleId, signer, handle, password: password || null });
    const shards = await client.rpc.walkShards(circleId, 64, client.signer);
    ensure(shards.length, 'circle not found', ProtocolError);
    const linked = shards.every((shard, i) => i === 0 || isShardLink(shards[i - 1], shard));
    ensure(linked, 'inconsistent circle history. check the original workspace address.', ProtocolError);
    const { circle, meta } = shards.at(-1);
    ensure(!meta?.next_circle, 'incomplete circle chain. refusing to open a stale workspace.', ProtocolError);
    ensure(meta?.initialized, 'circle is not initialized', ProtocolError);
    client.circleId = circle;
    client.shardChain = shards.map(s => s.circle);
    if (!client.signer) {
      ensure(password, 'password required to unlock onchain vault');
      const query = handle || meta.owner;
      const record = await client._view('get_vault', [query]);
      ensure(record?.exists && record.vault, `no onchain vault registered for ${query}`, AuthError);
      client.signer = new Signer(client.rpc, await openVaultV2Async(record.vault, password));
      client.handle = record.handle || handle;
    }
    client.ownerAddress = ownerAddress || client.signer.address;
    ensure(client.ownerAddress === meta.owner, OWNER_MISMATCH, AuthError);
    const wraps = await client._fetchEpochKeys();
    client.keyEpoch = Number(wraps.key_epoch || meta.key_epoch || 1);
    const failure = await client._loadEpochKeys({ ...wraps, salt: wraps.salt || meta.salt }, password);
    const usable = client.keysByEpoch.has(client.keyEpoch) && client.slotKey;
    const advice = 'check the password or request a signed member envelope';
    ensure(usable, `unable to unlock the active workspace key. ${advice}${detail(failure)}`, CryptoError);
    await client._refreshPrivacy().catch(err => {
      client.privacyError = errorMessage(err);
    });
    return client;
  }
  _view(method, params = []) {
    return this.rpc.viewJson(this.circleId, method, params, this.signer);
  }
  _read(method, params = []) {
    return retryRead(() => this._view(method, params));
  }
  _readMeta(circleId = this.circleId) {
    return retryRead(() => this.rpc.viewJson(circleId, 'get_meta', [], this.signer));
  }
  async _write(method, params, label = method) {
    return assertOk(await this.signer.circleCall(this.circleId, method, params), label);
  }
  _requireActiveKey() {
    const key = this.keysByEpoch.get(this.keyEpoch);
    ensure(key, `missing workspace key for current epoch ${this.keyEpoch}`, CryptoError);
    return key;
  }
  _seal(kind, data, scope = '') {
    const aad = recordAad(this.circleId, this.keyEpoch, kind, scope);
    return encryptJsonE2E3(this._requireActiveKey(), this.keyEpoch, data, aad);
  }
  _open(kind, payload, scope = '') {
    return decryptJsonE2E3(payload, this.keysByEpoch, epoch => recordAad(this.circleId, epoch, kind, scope));
  }
  _openOrLocked(kind, payload, scope = '') {
    if (!payload) return null;
    try {
      return this._open(kind, payload, scope).data;
    } catch (err) {
      return { locked: true, error: errorMessage(err) };
    }
  }
  async _fetchEpochKeys() {
    const { address } = this.signer;
    const read = from => this._view('get_epoch_keys', from ? [address, from, 128] : [address]);
    const pages = await collectPages(read, ({ next_epoch: nextEpoch }, from) => {
      const next = Number(nextEpoch || 0);
      const valid = !next || (Number.isSafeInteger(next) && next > Math.max(1, from) && next <= 10000);
      ensure(valid, 'invalid workspace epoch page', ProtocolError);
      return next;
    });
    const [first] = pages;
    const stable = pages.every(page => page.key_epoch === first.key_epoch && page.salt === first.salt);
    ensure(stable, 'workspace changed during key sync. try again', ProtocolError);
    const merge = field => pages.flatMap(page => page[field] || []);
    return { ...first, pw_wraps: merge('pw_wraps'), member_wraps: merge('member_wraps') };
  }
  _missingWraps(wraps) {
    return (wraps || []).filter(({ epoch }) => !this.keysByEpoch.has(Number(epoch)));
  }
  _keepBundle(epoch, { encKey, slotKey, raw }) {
    try {
      ensure(!this.slotKey || this.slotKey.equals(slotKey), 'inconsistent workspace slot key across epochs', CryptoError);
      this.keysByEpoch.set(Number(epoch), Buffer.from(encKey));
      this.slotKey ||= Buffer.from(slotKey);
    } finally {
      raw.fill(0);
    }
  }
  wipeKeys() {
    for (const key of this.keysByEpoch.values()) if (Buffer.isBuffer(key) || key instanceof Uint8Array) key.fill(0);
    this.keysByEpoch.clear();
    if (Buffer.isBuffer(this.slotKey) || this.slotKey instanceof Uint8Array) this.slotKey.fill(0);
    this.slotKey = null;
    this.password = '';
  }
  async _loadPasswordKeys({ pw_wraps: wraps, salt }, password, sharedKeks = null) {
    const keks = sharedKeks || new Map();
    try {
      for (const { wrap, epoch } of this._missingWraps(wraps))
        this._keepBundle(epoch, await unwrapEpochWithPasswordAsync(wrap, password, this.circleId, salt, epoch, keks));
    } finally {
      if (!sharedKeks) for (const kek of keks.values()) kek.fill(0);
    }
  }
  async _loadMemberKeys({ member_wraps: wraps }, allowUnsignedLegacy = false) {
    const missing = this._missingWraps(wraps);
    if (!missing.length) return '';
    const { address, privB64 } = this.signer;
    const { privKey, pubB64: recipientPubB64 } = await deriveP256FromSeed(privB64);
    const trust = { ownerAddress: this.ownerAddress || address, recipientPubB64, allowUnsignedLegacy };
    let failure = '';
    for (const { wrap, epoch } of missing) {
      try {
        this._keepBundle(epoch, await unwrapEpochForMember(wrap, privKey, this.circleId, epoch, address, trust));
      } catch (err) {
        failure ||= `epoch ${epoch}: ${errorMessage(err)}`;
      }
    }
    return failure;
  }
  async _loadEpochKeys(wraps, password, allowUnsignedLegacy = false, keks = null) {
    const isMember = Boolean(this.ownerAddress) && this.ownerAddress !== this.signer.address;
    let failure = '';
    try {
      if (password) await this._loadPasswordKeys(wraps, password, keks);
    } catch (err) {
      if (!isMember || !(err instanceof CryptoError)) throw err;
      failure = errorMessage(err);
    }
    return (await this._loadMemberKeys(wraps, allowUnsignedLegacy)) || failure;
  }
  async _adoptEpochKey({ epoch, key }, current) {
    const usable = Number(epoch) === current && Buffer.isBuffer(key) && key.length === 32;
    ensure(usable, `supplied epoch key does not match active onchain epoch ${current}`);
    const { enc_meta: payload } = (await this._view('get_meta')) || {};
    ensure(payload, 'cannot verify supplied epoch key without encrypted workspace metadata', ProtocolError);
    try {
      decryptJsonE2E3(payload, new Map([[current, key]]), recordAad(this.circleId, current, 'meta'));
    } catch (err) {
      throw new CryptoError('supplied epoch key does not match onchain workspace metadata', { cause: err });
    }
    this.keysByEpoch.set(current, Buffer.from(key));
  }
  async syncKeys(password = this.password, { allowUnsignedLegacy = false, epochKey = null, keks = null } = {}) {
    const wraps = await this._fetchEpochKeys();
    const current = Number(wraps.key_epoch || this.keyEpoch);
    const regressed = `workspace key epoch regressed (${current} < ${this.keyEpoch})`;
    ensure(current >= this.keyEpoch, regressed, ProtocolError);
    if (epochKey && !this.keysByEpoch.has(current)) await this._adoptEpochKey(epochKey, current);
    const failure = detail(await this._loadEpochKeys(wraps, password, allowUnsignedLegacy, keks));
    const loaded = this.keysByEpoch.has(current);
    const advice = 'reopen with the owner password or request a signed envelope';
    ensure(loaded || !this.keysByEpoch.size, `could not verify current member keys. ${advice}${failure}`, CryptoError);
    if (loaded) this.keyEpoch = current;
    return wraps;
  }
  async _refreshPrivacy() {
    try {
      const info = await this.rpc.circleInfo(this.circleId, this.signer);
      ensure(info?.privacy_class, 'circle info did not include a privacy class', ProtocolError);
      const known = MODE_FIELDS.filter(field => info[field]);
      const modes = Object.fromEntries(known.map(field => [field, `${info[field]}`.trim().toLowerCase()]));
      this.privacyClass = normalizePrivacyClass(modes.privacy_class);
      this.circleModes = modes;
      this.privacyError = '';
      return modes;
    } catch (err) {
      Object.assign(this, { privacyClass: '', circleModes: null, privacyError: errorMessage(err) });
      throw err;
    }
  }
  async getStatus({ includeEncrypted = true } = {}) {
    const encRead = includeEncrypted ? this.getEncryptedBalance() : Promise.resolve({ status: 'owner_only' });
    const reqs = [this._view('get_meta'), this.signer.balance(), encRead, this._refreshPrivacy()];
    const [meta, bal, enc, priv] = await Promise.allSettled(reqs);
    if (meta.status === 'rejected') throw meta.reason;
    if (priv.reason) this.privacyError = errorMessage(priv.reason);
    const [encVal, encErr] = [enc.value, enc.reason || enc.value?.error || enc.value?.pvac_error];
    const ids = { circle_id: this.circleId, rpc_url: this.rpcUrl, address: this.signer.address, handle: this.handle };
    const pObj = { privacy_class: priv.value?.privacy_class ?? null, ...(priv.reason && { privacy_error: this.privacyError }) };
    const bObj = { balance: bal.value?.balance ?? null, ...(bal.reason && { balance_error: errorMessage(bal.reason) }) };
    const errText = encErr && (enc.reason ? errorMessage(enc.reason) : String(encErr));
    const eBase = { encrypted_balance: encVal?.encrypted_balance ?? null, encrypted_status: encVal?.status || 'unavailable' };
    const eObj = { ...eBase, ...(errText && { encrypted_error: errText }), has_pvac_pubkey: Boolean(encVal?.has_pvac_pubkey) };
    const info = { info: this._openOrLocked('meta', meta.value.enc_meta), meta: meta.value };
    return { ...ids, ...pObj, ...bObj, ...eObj, ...info, unlocked_epochs: [...this.keysByEpoch.keys()].sort((a, b) => a - b) };
  }
}
