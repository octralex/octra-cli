import fs from 'node:fs';
import { AgentCloudClient } from './client.js';
import { resolveSigningWallet } from './client-secrets.js';
import { ensure, openVaultV2Async, unwrapEpochWithPasswordAsync, useAndWipe } from './crypto-kdf.js';
import { AuthError, errorMessage, ProtocolError, ValidationError } from './errors.js';
import { defaultStateDir } from './fs-safe.js';
import { buildLocalRecoveryRecord, isLocalWorkspaceId, localKdfScope, MAX_LOCAL_STORE_BYTES } from './local-store-format.js';
import { openLocalSecretValue, openStoreEnvelope, parseLocalRecoveryRecord, sealStoreEnvelope } from './local-store-format.js';
import { commitLocalStoreBytes, ensureLocalWorkspaceDir, localStorePaths, readStoreFile } from './local-store-io.js';
import { readStoreFileIfExists, withFileLock } from './local-store-io.js';
import { formatOctRaw, parseOctRaw } from './networks.js';
import { isPrimaryWalletAlias } from './wallets.js';
const CIRCLE_ONLY_MSG = 'requires an encrypted onchain Circle. run "octra backup"';
const failCircleOnly = () => {
  throw new ValidationError(CIRCLE_ONLY_MSG);
};
const DELEGATED_METHODS =
  '_chainTarget _putWallet resolveRecipientAddress listWallets createWallet importWallet addWatchWallet getWalletBalance getWalletTokens getWalletHistory callChain prepareWalletTx executePreparedWalletTx signWalletMessage getEncryptedBalance scanStealthOutputs preparePrivacyAction executePrivacyAction prepareResourceCompute executeResourceCompute runModelPrompt'.split(
    ' '
  );
const CIRCLE_ONLY_METHODS = 'addMember upgradeProgram rollover setReadOnly recoverLegacySecret circleInfo circleView'.split(' ');
export class LocalClientOps {
  resolveSigningWallet = name => resolveSigningWallet(this, name);
  walkMetaHistory = () => this.workspaceHistory();
  prepareSpace = () => this.circleCapacity();
  primaryOctraWalletMeta() {
    const chain = this.network === 'devnet' ? 'octra-devnet' : 'octra';
    const description = 'Primary Octra wallet (encrypted in local workspace)';
    const role = { is_primary: true, has_signer: true, policy: 'owner-only', tags: ['primary', 'octra'] };
    return { sid: 0, name: 'octra', chain, address: this.signer.address, rpc_url: this.rpcUrl, description, ...role, updated: 0 };
  }
  async _walletMeta(name) {
    let stored = null;
    try {
      stored = await this.getSecret(name, { callerRole: 'owner', metaOnly: true });
    } catch (err) {
      if (!isPrimaryWalletAlias(name) || !(err instanceof AuthError)) throw err;
    }
    if (stored?.kind === 'wallet' && !stored.archived) return stored;
    ensure(isPrimaryWalletAlias(name), `wallet "${name}" not found`);
    return this.primaryOctraWalletMeta();
  }
  async _resolveMember(handle) {
    return String(handle || '').toLowerCase() === String(this.handle || '').toLowerCase()
      ? { address: this.signer.address, resolved_from: `member:${this.handle}` }
      : null;
  }
  async withdrawOct(to, amount, isRaw = false) {
    const dec = isRaw ? formatOctRaw(parseOctRaw(amount, true)) : amount;
    const { prepared } = await this.prepareWalletTx({ name: 'octra', to, amount: dec });
    return this.executePreparedWalletTx('octra', prepared);
  }
  async *workspaceHistory() {
    this._ensureFresh();
    const listHeaders = async () => this._ensureFresh().contexts.map(({ body: _b, ...head }) => ({ ...head }));
    const fns = { listHeaders, listContexts: o => this.listContexts(o), getContext: (s, o) => this.getContext(s, o) };
    const hf = { listHandoffs: o => this.listHandoffs(o), getHandoff: (h, n) => this.getHandoff(h, n) };
    const head = { circle: this.workspaceId, index: 1, archived: false, bytes: Number(this._stat?.size || 0) };
    yield { ...head, meta: this._metaSnapshot(), workspace_mode: 'local', ...fns, ...hf };
  }
  async circleCapacity(pending = 0) {
    this._ensureFresh();
    const [used, limit] = [Number(this._stat?.size || 0), MAX_LOCAL_STORE_BYTES];
    const [threshold, used_pct] = [Math.floor(limit * 0.85), Math.min(100, Math.round((used / limit) * 1000) / 10)];
    const ids = { workspace_mode: 'local', workspace_id: this.workspaceId, circle: this.workspaceId, index: 1, previous: '' };
    const cap = { used, pending, limit, limit_source: 'local encrypted store', threshold };
    const flags = { needs_space: used + pending > threshold, expandable: false, read_only: false, privacy_class: 'local' };
    const tail = { privacy_error: null, needs_rollover: false, used_bytes: used, max_bytes: limit };
    return { ...ids, ...cap, ...flags, ...tail, free_bytes: Math.max(0, limit - used), used_pct };
  }
  async exportLocalRecovery() {
    this._ensureFresh();
    const { envelope } = readStoreFile(this.storePath);
    const net =
      this.network === 'mainnet' || this.network === 'devnet'
        ? this.network
        : this._state.meta.network === 'devnet'
          ? 'devnet'
          : 'mainnet';
    const info = { workspaceName: this._state.meta.name, handle: this.handle, owner: this.signer.address, network: net };
    return buildLocalRecoveryRecord({ ...info, store: envelope });
  }
}
for (const method of DELEGATED_METHODS) LocalClientOps.prototype[method] = AgentCloudClient.prototype[method];
for (const method of CIRCLE_ONLY_METHODS) LocalClientOps.prototype[method] = failCircleOnly;
async function openEnvelopeWithPassword(env, workspaceId, password, errPrefix) {
  const open = async (fn, msg) => {
    try {
      return await fn();
    } catch (err) {
      throw new AuthError(msg, { cause: err });
    }
  };
  const wallet = await open(() => openVaultV2Async(env.vault_v2, password), `wrong password or invalid ${errPrefix} vault`);
  const scope = localKdfScope(workspaceId);
  const unwrap = () => unwrapEpochWithPasswordAsync(env.pw_wrap, password, scope, env.kdf_salt, env.key_epoch);
  return { wallet, bundle: await open(unwrap, `wrong password for ${errPrefix} store`) };
}
export async function verifyLocalRecovery({ record, recovery, password }) {
  const parsed = parseLocalRecoveryRecord(record || recovery);
  ensure(
    typeof password === 'string' && password.length > 0,
    'workspace password required to verify local recovery file',
    AuthError
  );
  const { wallet, bundle } = await openEnvelopeWithPassword(parsed.store, parsed.workspace_id, password, 'local recovery');
  try {
    ensure(wallet.address === parsed.owner, 'local recovery vault does not match recovery owner', AuthError);
    const { state } = openStoreEnvelope(parsed.store, bundle.encKey);
    ensure(state.meta?.owner === wallet.address, 'local recovery inner owner mismatch', AuthError);
    useAndWipe(Buffer.from(wallet.private_key, 'base64'), seed => {
      for (const sec of state.secrets || [])
        openLocalSecretValue(seed, parsed.store.vault_salt, parsed.workspace_id, parsed.store.key_epoch, sec, sec.enc_value);
    });
    const counts = { contexts: state.contexts.length, handoffs: state.handoffs.length, secrets: state.secrets.length };
    const meta = { workspace_name: state.meta.name || parsed.workspace_name, handle: state.meta.handle || parsed.handle };
    const head = { ok: true, workspace_mode: 'local', workspace_id: parsed.workspace_id, owner: wallet.address };
    const tail = { network: parsed.network, key_epoch: parsed.store.key_epoch, write_seq: parsed.store.write_seq, counts };
    return {
      ...head,
      ...meta,
      ...tail,
      ...(state.meta?.migrated_circle_id && { migrated_circle_id: state.meta.migrated_circle_id })
    };
  } finally {
    bundle.raw.fill(0);
  }
}
export async function restoreLocalRecovery(ClientCls, opts) {
  const { record, recovery, password, stateDir = defaultStateDir(), confirmOverwrite = false } = opts;
  const expectedExistingSeq = opts.expectedExistingSeq;
  const parsed = parseLocalRecoveryRecord(record || recovery);
  const verified = await verifyLocalRecovery({ record: parsed, password });
  ensure(
    !verified.migrated_circle_id,
    `local workspace was graduated to Circle ${verified.migrated_circle_id}. switch to the Circle instead`
  );
  const paths = localStorePaths(parsed.workspace_id, stateDir);
  ensureLocalWorkspaceDir(parsed.workspace_id, stateDir);
  const bytes = Buffer.from(JSON.stringify(parsed.store, null, 2) + '\n', 'utf8');
  const lockOpts = { recoveryHint: `octra workspace unlock-store ${parsed.workspace_id}` };
  let previousSeq = null;
  await withFileLock(
    paths.lockPath,
    () => {
      ensure(!fs.existsSync(paths.gradPath), 'cannot restore workspace while graduation is in progress');
      let existing = { exists: false, envelope: null };
      let existingSeq = null;
      try {
        existing = readStoreFileIfExists(paths.storePath);
        if (existing.exists) existingSeq = existing.envelope.write_seq;
      } catch (err) {
        if (!confirmOverwrite) {
          const msg = `local workspace ${parsed.workspace_id} already exists (corrupt store: ${errorMessage(err)}). confirm overwrite explicitly`;
          throw Object.assign(new ValidationError(msg), {
            details: { existing_write_seq: 'corrupt', backup_write_seq: parsed.store.write_seq }
          });
        }
        existing = { exists: true, envelope: null };
        existingSeq = 'corrupt';
      }
      if (existing.exists) {
        previousSeq = existingSeq;
        if (!confirmOverwrite) {
          const [curSeq, bakSeq] = [existingSeq, parsed.store.write_seq];
          const msg = `local workspace ${parsed.workspace_id} already exists (current write_seq ${curSeq}, backup write_seq ${bakSeq}). confirm overwrite explicitly`;
          throw Object.assign(new ValidationError(msg), { details: { existing_write_seq: curSeq, backup_write_seq: bakSeq } });
        }
        if (expectedExistingSeq !== undefined && expectedExistingSeq !== null) {
          ensure(
            String(expectedExistingSeq).trim() === String(existingSeq),
            `--overwrite-seq (${expectedExistingSeq}) does not match current write_seq (${existingSeq}, backup write_seq ${parsed.store.write_seq})`
          );
        }
      }
      commitLocalStoreBytes(paths, bytes, { changePassword: confirmOverwrite });
    },
    lockOpts
  );
  const client = await ClientCls.unlock({ workspaceId: parsed.workspace_id, password, stateDir, network: parsed.network });
  const ov =
    previousSeq !== null ? { overwritten: true, previous_write_seq: previousSeq, backup_write_seq: parsed.store.write_seq } : {};
  return { ...verified, ...ov, client, store_path: paths.storePath };
}
export async function restoreLocalBackup({
  workspaceId,
  password,
  stateDir = defaultStateDir(),
  confirmRestore = false,
  expectedPrimarySeq,
  expectedBackupSeq
}) {
  ensure(isLocalWorkspaceId(workspaceId), 'valid local workspace ID required');
  ensure(typeof password === 'string' && password.length > 0, 'workspace password required', AuthError);
  const paths = localStorePaths(workspaceId, stateDir);
  const gradMsg = 'cannot restore backup while graduation is in progress. finish or run "octra backup --abort"';
  ensure(!fs.existsSync(paths.gradPath), gradMsg);
  const lockOpts = { recoveryHint: `octra workspace unlock-store ${workspaceId}` };
  return withFileLock(
    paths.lockPath,
    async () => {
      ensure(!fs.existsSync(paths.gradPath), gradMsg);
      const { envelope: bakEnv } = readStoreFile(paths.bakPath);
      ensure(bakEnv.workspace_id === workspaceId, 'backup workspace_id mismatch', ProtocolError);
      const { wallet, bundle } = await openEnvelopeWithPassword(bakEnv, workspaceId, password, 'backup');
      try {
        const { state } = openStoreEnvelope(bakEnv, bundle.encKey);
        ensure(state.meta?.owner === wallet.address, 'backup owner mismatch', AuthError);
        let [primarySeq, primaryError] = ['unavailable', ''];
        try {
          const { envelope: pEnv } = readStoreFile(paths.storePath);
          ensure(pEnv.workspace_id === workspaceId, 'primary workspace_id mismatch', ProtocolError);
          ensure(pEnv.write_seq < Number.MAX_SAFE_INTEGER, 'primary write_seq out of range', ProtocolError);
          const sameKey = pEnv.key_epoch === bakEnv.key_epoch && pEnv.kdf_salt === bakEnv.kdf_salt;
          const pOpen = sameKey ? null : await openEnvelopeWithPassword(pEnv, workspaceId, password, 'primary');
          try {
            const pKey = pOpen ? pOpen.bundle.encKey : bundle.encKey;
            const { state: pState } = openStoreEnvelope(pEnv, pKey);
            ensure(pState.meta?.owner === wallet.address, 'primary owner mismatch', AuthError);
            primarySeq = pEnv.write_seq;
          } finally {
            pOpen?.bundle.raw.fill(0);
          }
        } catch (err) {
          primaryError = errorMessage(err);
        }
        const errField = primaryError ? { primary_error: primaryError } : {};
        const meta = {
          workspace_id: workspaceId,
          primary_write_seq: primarySeq,
          backup_write_seq: bakEnv.write_seq,
          ...errField
        };
        if (!confirmRestore) return { ok: false, requires_confirmation: true, ...meta };
        if (expectedPrimarySeq !== undefined && String(expectedPrimarySeq) !== String(primarySeq))
          ensure(
            false,
            `local store changed during confirmation (current primary ${primarySeq}, expected ${expectedPrimarySeq}). retry restore-backup`
          );
        if (expectedBackupSeq !== undefined && String(expectedBackupSeq) !== String(bakEnv.write_seq))
          ensure(
            false,
            `local backup changed during confirmation (current backup ${bakEnv.write_seq}, expected ${expectedBackupSeq}). retry restore-backup`
          );
        const nextSeq = Math.max(typeof primarySeq === 'number' ? primarySeq : 0, bakEnv.write_seq) + 1;
        state.write_seq = nextSeq;
        const nextEnv = sealStoreEnvelope({ ...bakEnv, write_seq: nextSeq }, bundle.encKey, state);
        commitLocalStoreBytes(paths, Buffer.from(JSON.stringify(nextEnv, null, 2) + '\n', 'utf8'), { changePassword: true });
        return { ok: true, ...meta, restored_write_seq: nextSeq };
      } finally {
        bundle.raw.fill(0);
      }
    },
    lockOpts
  );
}
