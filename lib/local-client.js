import fs from 'node:fs';
import { AGENT_IDS } from './agent-names.js';
import { signerWallet } from './client-base.js';
import { CIRCLE_RE, createVaultV2Async, ensure, generateEpochBundle, generateWallet, normalizeWallet } from './crypto-kdf.js';
import { openVaultV2Async, randomSaltHex, unwrapEpochWithPasswordAsync, useAndWipe } from './crypto-kdf.js';
import { wrapEpochWithPasswordAsync } from './crypto-kdf.js';
import { AuthError, CryptoError, errorMessage, IoError, ProtocolError, ValidationError } from './errors.js';
import { defaultStateDir } from './fs-safe.js';
import { restoreLocalBackup, restoreLocalRecovery, verifyLocalRecovery } from './local-client-ops.js';
import { LocalClientRecords } from './local-client-records.js';
import { assertSealedSize, createEmptyLocalState, generateLocalWorkspaceId, isLocalWorkspaceId } from './local-store-format.js';
import { LOCAL_CAPS, LOCAL_STORE_FORMAT, localKdfScope, openLocalSecretValue, openStoreEnvelope } from './local-store-format.js';
import { sealLocalSecretValue, sealStoreEnvelope, validateHandle, validateWorkspaceName } from './local-store-format.js';
import { commitLocalStoreBytes, ensureLocalWorkspaceDir, localStorePaths, readStoreFile, statSame } from './local-store-io.js';
import { withFileLock } from './local-store-io.js';
import { resolveNetwork } from './networks.js';
import { Rpc, Signer } from './rpc-core.js';
const GRAD_ACTIVE = 'local workspace graduation is in progress. finish or run "octra backup --abort"';
const requirePw = (pw, msg) => ensure(typeof pw === 'string' && pw.length >= 12, msg);
const keyBuf = k => (typeof k === 'string' ? Buffer.from(k, 'base64') : Buffer.from(k));
const withSeed = (signer, fn) => useAndWipe(Buffer.from(signer.privB64, 'base64'), fn);
const serializeEnv = env => Buffer.from(JSON.stringify(env, null, 2) + '\n', 'utf8');
function reencryptSecrets(secrets, seed32, vaultSalt, workspaceId, oldEpoch, newEpoch) {
  return secrets.map(rec => {
    const content = openLocalSecretValue(seed32, vaultSalt, workspaceId, oldEpoch, rec, rec.enc_value);
    const next = { ...rec, key_epoch: newEpoch };
    next.enc_value = sealLocalSecretValue(seed32, vaultSalt, workspaceId, newEpoch, next, content);
    return next;
  });
}
function fromOpened(o) {
  const keys = { encKey: Buffer.from(o.bundle.encKey), slotKey: Buffer.from(o.bundle.slotKey) };
  const salts = { vaultSalt: o.envelope.vault_salt, kdfSalt: o.envelope.kdf_salt, keyEpoch: o.envelope.key_epoch };
  const disk = { lastWriteSeq: o.envelope.write_seq, envelope: o.envelope, state: o.state, stat: o.stat };
  return new LocalWorkspaceClient({ ...o, signer: o.wallet, ownerAddress: o.wallet.address, ...keys, ...salts, ...disk });
}
export class LocalWorkspaceClient extends LocalClientRecords {
  constructor(opts) {
    super();
    const net = resolveNetwork({ network: opts.network || 'mainnet', rpcUrl: opts.rpcUrl || '' });
    const [rpcUrl, stateDir] = [opts.rpcUrl || net.rpc_url, opts.stateDir || defaultStateDir()];
    const [rpc, paths] = [new Rpc(rpcUrl, net.id), localStorePaths(opts.workspaceId, stateDir)];
    const [encKey, slotKey, epoch] = [keyBuf(opts.encKey), keyBuf(opts.slotKey), Number(opts.keyEpoch || 1)];
    const signer = new Signer(rpc, opts.signer?.privB64 ? signerWallet(opts.signer) : opts.signer);
    const core = { workspaceMode: 'local', workspaceId: opts.workspaceId, circleId: null, stateDir, paths };
    const netInfo = { storePath: opts.storePath || paths.storePath, network: net.id, rpcUrl, rpc, signer };
    const user = { ownerAddress: opts.ownerAddress || signer.address, handle: opts.handle || 'owner' };
    const sec = { password: opts.password ?? null, keyEpoch: epoch, keysByEpoch: new Map([[epoch, encKey]]), slotKey };
    const salts = { vaultSalt: opts.vaultSalt || '', kdfSalt: opts.kdfSalt || '', lastWriteSeq: Number(opts.lastWriteSeq || 1) };
    const disk = { _envelope: opts.envelope || null, _state: opts.state || null, _stat: opts.stat || null };
    Object.assign(this, core, netInfo, user, sec, salts, { privacyClass: 'local', privacyError: '' }, disk);
  }
  static async create(opts = {}) {
    const { workspaceName = 'local workspace', handle = 'owner', password, network = 'mainnet', rpcUrl = '' } = opts;
    const stateDir = opts.stateDir || defaultStateDir();
    requirePw(password, 'workspace password must be at least 12 characters');
    const [name, cleanHandle] = [validateWorkspaceName(workspaceName), validateHandle(handle)];
    const [net, wallet] = [resolveNetwork({ network, rpcUrl }), opts.wallet ? normalizeWallet(opts.wallet) : generateWallet()];
    const [wid, kdfSalt, vaultSalt] = [generateLocalWorkspaceId(), randomSaltHex(16), randomSaltHex(16)];
    const paths = localStorePaths(wid, stateDir);
    ensureLocalWorkspaceDir(wid, stateDir);
    const bundle = generateEpochBundle();
    try {
      const [pw_wrap, vault_v2] = await Promise.all([
        wrapEpochWithPasswordAsync(bundle.raw, password, localKdfScope(wid), kdfSalt, 1),
        createVaultV2Async(wallet, password)
      ]);
      const init = { workspaceId: wid, workspaceName: name, handle: cleanHandle, owner: wallet.address, network: net.id };
      const state = createEmptyLocalState({ ...init, agents: AGENT_IDS });
      const head = { format: LOCAL_STORE_FORMAT, workspace_id: wid, kdf_salt: kdfSalt, vault_salt: vaultSalt };
      const envelope = sealStoreEnvelope({ ...head, key_epoch: 1, write_seq: 1, pw_wrap, vault_v2 }, bundle.encKey, state);
      const lockOpts = { recoveryHint: `octra workspace unlock-store ${wid}` };
      const stat = await withFileLock(paths.lockPath, () => commitLocalStoreBytes(paths, serializeEnv(envelope)), lockOpts);
      const ctx = { workspaceId: wid, stateDir, storePath: paths.storePath, network: net.id, rpcUrl: rpcUrl || net.rpc_url };
      const client = fromOpened({ ...ctx, wallet, handle: cleanHandle, password, bundle, envelope, state, stat });
      const info = { workspace_mode: 'local', workspace_id: wid, workspace_name: name, owner: wallet.address };
      return { client, ...info, handle: cleanHandle, network: net.id, store_path: paths.storePath };
    } finally {
      bundle.raw.fill(0);
    }
  }
  static async unlock({ workspaceId, password, stateDir = defaultStateDir(), network = '', rpcUrl = '', allowMigrated = false }) {
    ensure(isLocalWorkspaceId(workspaceId), 'valid local workspace ID required');
    ensure(typeof password === 'string' && password.length > 0, 'workspace password required', AuthError);
    const paths = localStorePaths(workspaceId, stateDir);
    const { envelope, stat } = readStoreFile(paths.storePath);
    ensure(envelope.workspace_id === workspaceId, 'local store workspace_id mismatch', ProtocolError);
    let [wallet, bundle] = [null, null];
    try {
      wallet = await openVaultV2Async(envelope.vault_v2, password);
      const scope = localKdfScope(workspaceId);
      bundle = await unwrapEpochWithPasswordAsync(envelope.pw_wrap, password, scope, envelope.kdf_salt, envelope.key_epoch);
    } catch (err) {
      throw new AuthError('wrong workspace password', { cause: err });
    }
    try {
      const { state } = openStoreEnvelope(envelope, bundle.encKey);
      ensure(state.meta?.owner === wallet.address, 'local store owner does not match encrypted wallet', AuthError);
      ensure(
        allowMigrated || !state.meta?.migrated_circle_id,
        `local workspace was graduated to Circle ${state.meta?.migrated_circle_id}. switch to the Circle instead`
      );
      const net = resolveNetwork({ network: network || state.meta.network || 'mainnet', rpcUrl });
      const ctx = { workspaceId, stateDir, storePath: paths.storePath, network: net.id, rpcUrl: rpcUrl || net.rpc_url };
      const handle = state.meta.handle || 'owner';
      return fromOpened({ ...ctx, wallet, handle, password, bundle, envelope, state, stat });
    } finally {
      bundle.raw.fill(0);
    }
  }
  static fromSessionState(s) {
    ensure(s?.workspace_mode === 'local' && isLocalWorkspaceId(s.workspace_id), 'invalid local session state');
    const base = { workspaceId: s.workspace_id, stateDir: s.stateDir || defaultStateDir(), storePath: s.store_path };
    const net = { network: s.network, rpcUrl: s.rpcUrl, signer: s.wallet, ownerAddress: s.ownerAddress, handle: s.handle };
    const sec = { password: null, keyEpoch: s.keyEpoch, encKey: s.encKey, slotKey: s.slotKey };
    const salts = { vaultSalt: s.vault_salt, kdfSalt: s.kdf_salt, lastWriteSeq: s.lastWriteSeq || 1 };
    const client = new LocalWorkspaceClient({ ...base, ...net, ...sec, ...salts });
    client._reloadFromDisk();
    return client;
  }
  exportSessionState() {
    const encKey = this._activeKey().toString('base64');
    const ids = { workspace_mode: 'local', workspace_id: this.workspaceId, circle_id: null, store_path: this.storePath };
    const net = { stateDir: this.stateDir, rpcUrl: this.rpcUrl, network: this.network, ownerAddress: this.ownerAddress };
    const user = { handle: this.handle, privacyClass: 'local', keyEpoch: this.keyEpoch, vault_salt: this.vaultSalt };
    const sec = { kdf_salt: this.kdfSalt, lastWriteSeq: this.lastWriteSeq, wallet: signerWallet(this.signer), encKey };
    return {
      ...ids,
      ...net,
      ...user,
      ...sec,
      slotKey: this.slotKey.toString('base64'),
      keysByEpoch: { [this.keyEpoch]: encKey }
    };
  }
  wipeKeys() {
    this.password = null;
    this.slotKey?.fill(0);
    for (const k of this.keysByEpoch.values()) k.fill(0);
    this.keysByEpoch.clear();
  }
  _activeKey() {
    const key = this.keysByEpoch.get(this.keyEpoch);
    ensure(key, `missing local workspace key for epoch ${this.keyEpoch}`, CryptoError);
    return key;
  }
  _replaceActiveKey(epoch, key) {
    for (const k of this.keysByEpoch.values()) k.fill(0);
    this.keysByEpoch.clear();
    this.keysByEpoch.set(epoch, Buffer.from(key));
    this.keyEpoch = epoch;
  }
  _applyLoaded(envelope, state, stat) {
    const meta = { lastWriteSeq: envelope.write_seq, kdfSalt: envelope.kdf_salt, vaultSalt: envelope.vault_salt };
    Object.assign(this, { _envelope: envelope, _state: state, _stat: stat, handle: state.meta.handle || this.handle }, meta);
    return state;
  }
  _reloadFromDisk() {
    const { envelope, stat } = readStoreFile(this.storePath);
    ensure(envelope.workspace_id === this.workspaceId, 'local store workspace_id mismatch', ProtocolError);
    const badSeq = `local store rollback detected (${envelope.write_seq} < ${this.lastWriteSeq})`;
    ensure(envelope.write_seq >= this.lastWriteSeq, badSeq, ProtocolError);
    const badEp = `local workspace key epoch changed (${envelope.key_epoch} != ${this.keyEpoch}). unlock again`;
    ensure(envelope.key_epoch === this.keyEpoch, badEp, CryptoError);
    ensure(!this.vaultSalt || envelope.vault_salt === this.vaultSalt, 'local store vault_salt changed on disk', CryptoError);
    const { state } = openStoreEnvelope(envelope, this._activeKey());
    ensure(state.meta?.owner === this.signer.address, 'local store owner mismatch', AuthError);
    return this._applyLoaded(envelope, state, stat);
  }
  _ensureFresh() {
    if (!this._state || !this._stat) return this._reloadFromDisk();
    let st;
    try {
      st = fs.lstatSync(this.storePath);
    } catch (err) {
      throw new IoError(`failed to stat local store: ${errorMessage(err)}`, { cause: err });
    }
    ensure(!st.isSymbolicLink() && st.isFile(), 'refusing non-regular local store file', IoError);
    return statSame(st, this._stat) ? this._state : this._reloadFromDisk();
  }
  _assertNoGraduation(allow) {
    if (!allow && fs.existsSync(this.paths.gradPath)) throw new ValidationError(GRAD_ACTIVE);
  }
  async _mutate(fn, { allowDuringGraduation = false, changePassword = false } = {}) {
    this._assertNoGraduation(allowDuringGraduation);
    const lockOpts = { recoveryHint: `octra workspace unlock-store ${this.workspaceId}` };
    return withFileLock(
      this.paths.lockPath,
      async () => {
        this._assertNoGraduation(allowDuringGraduation);
        const [loaded, env] = [this._reloadFromDisk(), this._envelope];
        const state = JSON.parse(JSON.stringify(loaded));
        const out = await fn(state, env);
        try {
          const nextSeq = env.write_seq + 1;
          const [nextEpoch, nextKey] = [out?.nextEpoch ?? env.key_epoch, out?.nextKey ?? this._activeKey()];
          const head = { format: LOCAL_STORE_FORMAT, workspace_id: this.workspaceId, kdf_salt: out?.nextKdfSalt || env.kdf_salt };
          const wraps = { vault_salt: env.vault_salt, key_epoch: nextEpoch, write_seq: nextSeq };
          const keys = { pw_wrap: out?.nextPwWrap || env.pw_wrap, vault_v2: out?.nextVaultV2 || env.vault_v2 };
          Object.assign(state, { write_seq: nextSeq, key_epoch: nextEpoch });
          state.meta.updated_at = new Date().toISOString();
          const nextEnv = sealStoreEnvelope({ ...head, ...wraps, ...keys }, nextKey, state);
          const stat = commitLocalStoreBytes(this.paths, serializeEnv(nextEnv), { changePassword });
          if (out?.nextKey) this._replaceActiveKey(nextEpoch, out.nextKey);
          this._applyLoaded(nextEnv, state, stat);
          return out?.result;
        } finally {
          out?.nextKey?.fill(0);
        }
      },
      lockOpts
    );
  }
  async setNetwork(targetNetwork) {
    ensure(targetNetwork === 'mainnet' || targetNetwork === 'devnet', 'network must be mainnet or devnet');
    const net = resolveNetwork({ network: targetNetwork });
    const res = await this._mutate(s => {
      s.meta.network = net.id;
      return { result: { ok: true, workspace_id: this.workspaceId, network: net.id, rpc_url: net.rpc_url } };
    });
    const rpc = new Rpc(net.rpc_url, net.id);
    Object.assign(this, { network: net.id, rpcUrl: net.rpc_url, rpc, signer: new Signer(rpc, signerWallet(this.signer)) });
    return res;
  }
  async stampMigratedCircle(circleId) {
    ensure(CIRCLE_RE.test(circleId || ''), 'valid migrated circle ID required');
    return this._mutate(
      s => {
        s.meta.migrated_circle_id = circleId;
        return { result: { ok: true, workspace_id: this.workspaceId, migrated_circle_id: circleId } };
      },
      { allowDuringGraduation: true }
    );
  }
  _metaSnapshot() {
    const s = this._ensureFresh();
    const counts = { context_count: s.contexts.length, handoff_count: s.handoffs.length, secret_count: s.secrets.length };
    const head = { owner: s.meta.owner, initialized: true, key_epoch: s.key_epoch, write_seq: s.write_seq };
    return { ...head, ...counts, migrated_circle_id: s.meta.migrated_circle_id || '' };
  }
  async getStatus() {
    const s = this._ensureFresh();
    const ids = { workspace_mode: 'local', workspace_id: this.workspaceId, circle_id: null, rpc_url: this.rpcUrl };
    const bal = { balance: null, encrypted_balance: null, encrypted_status: 'local_offline', has_pvac_pubkey: false };
    const info = { name: s.meta.name, description: s.meta.description || '', created_at: s.meta.created_at };
    const who = { network: this.network, address: this.signer.address, handle: this.handle, privacy_class: 'local' };
    return { ...ids, ...who, ...bal, info, meta: this._metaSnapshot(), unlocked_epochs: [this.keyEpoch] };
  }
  async listMembers() {
    const s = this._ensureFresh();
    const member = { addr: s.meta.owner, role: 1, allowed: true, enc_pubkey: '', profile: s.profile || { label: this.handle } };
    return { total: 1, truncated: false, members: [member] };
  }
  listAllMembers() {
    return this.listMembers();
  }
  async updateOwnProfile(profile) {
    return this._mutate(s => {
      const next = { ...(s.profile || {}), ...(profile || {}), updated_at: new Date().toISOString() };
      assertSealedSize(next, LOCAL_CAPS.profile, 'member profile', this.keyEpoch);
      s.profile = next;
      return { result: { ok: true, addr: this.signer.address, profile: s.profile } };
    });
  }
  async _verifyPw(env, password) {
    const scope = localKdfScope(this.workspaceId);
    (await unwrapEpochWithPasswordAsync(env.pw_wrap, password, scope, env.kdf_salt, env.key_epoch)).raw.fill(0);
  }
  async _runKeyMutation(password, buildNext, mutateOpts) {
    const bundle = generateEpochBundle(this.slotKey);
    try {
      return await this._mutate(async (s, env) => {
        await this._verifyPw(env, password);
        const nextEpoch = env.key_epoch + 1;
        const reenc = seed => reencryptSecrets(s.secrets, seed, env.vault_salt, this.workspaceId, env.key_epoch, nextEpoch);
        s.secrets = withSeed(this.signer, reenc);
        return buildNext(s, env, bundle, nextEpoch);
      }, mutateOpts);
    } finally {
      bundle.raw.fill(0);
    }
  }
  async rotateKeyEpoch({ password = this.password, newPassword = '' } = {}) {
    requirePw(password, 'workspace password required to rotate key epoch');
    if (newPassword) return this.changePassword(newPassword, { password });
    const scope = localKdfScope(this.workspaceId);
    return this._runKeyMutation(password, async (_s, env, bundle, nextEpoch) => {
      const nextPwWrap = await wrapEpochWithPasswordAsync(bundle.raw, password, scope, env.kdf_salt, nextEpoch);
      const result = { ok: true, key_epoch: nextEpoch, workspace_id: this.workspaceId };
      return { nextEpoch, nextKey: Buffer.from(bundle.encKey), nextPwWrap, result };
    });
  }
  async changePassword(newPassword, { password = this.password, onPasswordCommitted = null } = {}) {
    requirePw(newPassword, 'new password must be at least 12 characters');
    requirePw(password, 'current workspace password required');
    const scope = localKdfScope(this.workspaceId);
    const res = await this._runKeyMutation(
      password,
      async (_s, _env, bundle, nextEpoch) => {
        const nextKdfSalt = randomSaltHex(16);
        const [nextPwWrap, nextVaultV2] = await Promise.all([
          wrapEpochWithPasswordAsync(bundle.raw, newPassword, scope, nextKdfSalt, nextEpoch),
          createVaultV2Async(signerWallet(this.signer), newPassword)
        ]);
        const result = { ok: true, key_epoch: nextEpoch, workspace_id: this.workspaceId, vault_v2: nextVaultV2 };
        return { nextEpoch, nextKey: Buffer.from(bundle.encKey), nextKdfSalt, nextPwWrap, nextVaultV2, result };
      },
      { changePassword: true }
    );
    this.password = newPassword;
    if (typeof onPasswordCommitted === 'function')
      await onPasswordCommitted({ ...res, enc_key_b64: this._activeKey().toString('base64') });
    return res;
  }
  async syncKeys(password = this.password, { epochKey = null } = {}) {
    const { envelope, stat } = readStoreFile(this.storePath);
    ensure(envelope.workspace_id === this.workspaceId, 'local store workspace_id mismatch', ProtocolError);
    ensure(envelope.vault_salt === this.vaultSalt, 'local store vault_salt changed unexpectedly', ProtocolError);
    ensure(envelope.write_seq >= this.lastWriteSeq, 'local store rollback detected', ProtocolError);
    ensure(envelope.key_epoch >= this.keyEpoch, 'local workspace key epoch regressed', ProtocolError);
    const hasKey = epochKey && Number(epochKey.epoch) === envelope.key_epoch && Buffer.isBuffer(epochKey.key);
    if (hasKey && epochKey.key.length === 32) {
      const { state } = openStoreEnvelope(envelope, epochKey.key);
      ensure(state.meta?.owner === this.signer.address, 'local store owner mismatch', AuthError);
      this._replaceActiveKey(envelope.key_epoch, epochKey.key);
      return (this._applyLoaded(envelope, state, stat), { ok: true, key_epoch: this.keyEpoch });
    }
    if (envelope.key_epoch === this.keyEpoch) return (this._reloadFromDisk(), { ok: true, key_epoch: this.keyEpoch });
    ensure(password, 'password or epoch key required to sync rotated local workspace', AuthError);
    const scope = localKdfScope(this.workspaceId);
    const bundle = await unwrapEpochWithPasswordAsync(envelope.pw_wrap, password, scope, envelope.kdf_salt, envelope.key_epoch);
    try {
      ensure(bundle.slotKey.equals(this.slotKey), 'inconsistent local workspace slotKey', CryptoError);
      const { state } = openStoreEnvelope(envelope, bundle.encKey);
      ensure(state.meta?.owner === this.signer.address, 'local store owner mismatch', AuthError);
      this._replaceActiveKey(envelope.key_epoch, bundle.encKey);
      return (this._applyLoaded(envelope, state, stat), { ok: true, key_epoch: this.keyEpoch });
    } finally {
      bundle.raw.fill(0);
    }
  }
  static verifyLocalRecovery = verifyLocalRecovery;
  static restoreLocalRecovery = opts => restoreLocalRecovery(LocalWorkspaceClient, opts);
  static restoreBackup = restoreLocalBackup;
}
