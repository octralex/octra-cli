import crypto from 'node:crypto';
import { ClientBase, isSupportedCircleVersion, signerWallet } from './client-base.js';
import { decryptJsonE2E3, deriveP256FromSeed, encryptJsonE2E3, ownerVaultKey } from './crypto-e2e.js';
import { parseE2E3, recordAad, wrapEpochForMember } from './crypto-e2e.js';
import { CIRCLE_RE, createVaultV2Async, derivePasswordKekAsync, ensure, randomSaltHex, useAndWipe } from './crypto-kdf.js';
import { unwrapEpochWithPasswordAsync, wrapEpochWithPasswordAsync } from './crypto-kdf.js';
import { AuthError, CryptoError, errorMessage, ProtocolError } from './errors.js';
const [MAX_KEY_EPOCHS, WRAPS_PER_WRITE] = [128, 32];
const [INLINE_META_BYTES, PARENT_KEYS] = [1450, 'owner_parent_keys_v2'];
const LEGACY_RECORD = 'vault record uses legacy or unverified format. open with --legacy-recovery using the owner wallet';
const ROTATION_LIMIT = 'workspace reached the 128-epoch key rotation limit. run rollover to start a fresh Circle shard.';
export function requirePassword(value, message) {
  ensure(typeof value === 'string' && value.length >= 12, message);
}
export class ClientKeys extends ClientBase {
  async listMembers(page = 1, limit = 50) {
    const res = await this._view('get_members', [page, limit]);
    const profile = member => this._openOrLocked('profile', member.enc_profile, member.addr);
    const members = (res.members || []).map(member => ({ ...member, profile: profile(member) }));
    return { total: res.total, truncated: Boolean(res.truncated), members };
  }
  async listAllMembers(limit = 50) {
    const [step, found] = [Math.max(1, Math.min(50, Math.floor(Number(limit) || 50))), new Map()];
    let total = 0;
    for (let page = 1, known = -1; found.size > known; page++) {
      const res = await this.listMembers(page, step);
      if (res.truncated && step > 10) return this.listAllMembers(Math.max(10, Math.floor(step / 2)));
      total = Number(res.total || total);
      known = found.size;
      for (const member of res.members) if (member?.addr && !found.has(member.addr)) found.set(member.addr, member);
      if (found.size >= total || (res.members.length < step && !res.truncated)) break;
    }
    return { total, members: [...found.values()] };
  }
  async _requireEnvelopeOwner(action) {
    const meta = await this._view('get_meta');
    const allowed = meta?.owner === this.signer.address && isSupportedCircleVersion(meta.version);
    ensure(allowed, `${action} the owner and a new Circle with signed member envelopes. run octra security`, AuthError);
    return meta;
  }
  async _withEpochBundle(key, use) {
    const raw = Buffer.concat([key, this.slotKey]);
    try {
      return await use(raw);
    } finally {
      raw.fill(0);
    }
  }
  async _memberWraps(members, raw, epoch) {
    const lines = [];
    for (const { addr, enc_pubkey: key } of members)
      lines.push(`${addr} ${await wrapEpochForMember(raw, key, this.circleId, epoch, addr, this.signer)}`);
    return lines;
  }
  async _publishWraps(epoch, lines) {
    const receipts = [];
    for (let i = 0; i < lines.length; i += WRAPS_PER_WRITE) {
      const batch = lines.slice(i, i + WRAPS_PER_WRITE).join('\n');
      receipts.push((await this._write('set_member_keys', [epoch, batch])).tx_hash);
    }
    return receipts;
  }
  async addMember({ addr, role = 0, encPubkey = '', label = '' }) {
    ensure(CIRCLE_RE.test(addr || ''), 'valid member oct... address required');
    const key = this._requireActiveKey();
    await this._requireEnvelopeOwner('member changes require');
    const profile = { label, updated_at: new Date().toISOString() };
    const sealed = label ? this._seal('profile', profile, addr) : '';
    ensure(sealed.length <= 2048, `member profile is too large (${sealed.length} of 2048 bytes). shorten label`);
    const recipients = encPubkey ? [{ addr, enc_pubkey: encPubkey }] : [];
    const lines = await this._withEpochBundle(key, raw => this._memberWraps(recipients, raw, this.keyEpoch));
    const { tx_hash } = await this._write('set_member', [addr, 1, Number(role), encPubkey, sealed]);
    const [wrappedTx = null] = await this._publishWraps(this.keyEpoch, lines);
    return { ok: true, addr, role: Number(role), tx_hash, wrapped_tx: wrappedTx };
  }
  _resealMeta(payload, key, epoch) {
    try {
      return encryptJsonE2E3(key, epoch, this._open('meta', payload).data, recordAad(this.circleId, epoch, 'meta'));
    } catch (err) {
      throw new CryptoError(`cannot re-encrypt workspace metadata for epoch ${epoch}: ${errorMessage(err)}`, { cause: err });
    }
  }
  async _checkPassword(password, keks = null) {
    const { pw_wraps: wraps, salt } = await this._fetchEpochKeys();
    const last = wraps.at(-1);
    ensure(last, `password wrap missing for circle ${this.circleId}`, ProtocolError);
    (await unwrapEpochWithPasswordAsync(last.wrap, password, this.circleId, salt, last.epoch, keks)).raw.fill(0);
    return { salt, wraps };
  }
  _allEpochKeys() {
    return Array.from({ length: this.keyEpoch }, (_, i) => {
      const key = this.keysByEpoch.get(i + 1);
      ensure(key, `cannot re-wrap missing key for epoch ${i + 1}`, CryptoError);
      return [i + 1, key];
    });
  }
  async rotateKeyEpoch(opts = {}) {
    const { revokeAddr = '', password = this.password, newPassword = '', includeOwnerWrap = 'auto' } = opts;
    requirePassword(password, 'workspace password required to rotate key epoch');
    if ((newPassword ?? '') !== '') requirePassword(newPassword, 'new password must be at least 12 characters');
    const { circleId, signer } = this;
    ensure(!revokeAddr || (CIRCLE_RE.test(revokeAddr) && revokeAddr !== signer.address), 'invalid revokeAddr');
    const meta = await this._requireEnvelopeOwner('rotation requires');
    const { members, total } = await this.listAllMembers();
    ensure(members.length === total, 'incomplete member list. no key rotation submitted', ProtocolError);
    const metaEpoch = Number(meta.key_epoch);
    const epoch = metaEpoch + 1;
    ensure(epoch <= MAX_KEY_EPOCHS, ROTATION_LIMIT);
    ensure(meta.enc_meta, `missing encrypted workspace metadata for epoch ${epoch}. refusing to rotate key epoch`, ProtocolError);
    const oldKeks = new Map();
    let [wrapPassword, wrapSalt, wrapKek, nextKek, change, rotated] = [password, '', oldKeks, null, null, null];
    try {
      const { salt: checkSalt, wraps } = await this._checkPassword(password, oldKeks);
      const ok = (!meta.salt || !checkSalt || meta.salt === checkSalt) && Number(wraps.at(-1)?.epoch || 0) <= metaEpoch;
      ensure(ok, 'workspace changed during rotation. retry', ProtocolError);
      wrapSalt = checkSalt || meta.salt;
      if (newPassword) {
        await this.syncKeys(password, { keks: oldKeks });
        ensure(this.keyEpoch === metaEpoch, 'workspace key epoch changed during rotation. retry', ProtocolError);
        this._allEpochKeys();
      }
      const listed = members.some(m => m.addr === signer.address && m.enc_pubkey);
      const hybrid = includeOwnerWrap === true || (includeOwnerWrap === 'auto' && listed);
      const recipients = members.filter(m => m.allowed && m.enc_pubkey && m.addr !== signer.address && m.addr !== revokeAddr);
      const encKey = crypto.randomBytes(32);
      let [ownerWrap, lines, encMeta] = ['', [], ''];
      try {
        encMeta = this._resealMeta(meta.enc_meta, encKey, epoch);
        await this._withEpochBundle(encKey, async raw => {
          const owner = hybrid ? (await deriveP256FromSeed(signer.privB64)).pubB64 : '';
          ownerWrap = owner && (await wrapEpochForMember(raw, owner, circleId, epoch, signer.address, signer));
          lines = await this._memberWraps(recipients, raw, epoch);
        });
        if (newPassword) {
          wrapSalt = randomSaltHex(16);
          nextKek = await derivePasswordKekAsync(newPassword, circleId, wrapSalt);
          const { onPasswordCommitted } = opts;
          change = await this.changePassword(newPassword, { salt: wrapSalt, kek: nextKek, skipSync: true, onPasswordCommitted });
          [wrapPassword, wrapKek] = [newPassword, nextKek];
        }
        const pwWrap = await this._withEpochBundle(encKey, raw =>
          wrapEpochWithPasswordAsync(raw, wrapPassword, circleId, wrapSalt, epoch, wrapKek)
        );
        rotated = await this._write('rotate_key_epoch', [revokeAddr || '', pwWrap, ownerWrap, encMeta]);
      } catch (err) {
        encKey.fill(0);
        if (change && err && typeof err === 'object') {
          err.details = { ...(err.details || {}), password_change: change };
          const note = ` (workspace password already changed onchain, tx ${change.tx_hash})`;
          if (typeof err.message === 'string' && !err.message.includes('password already changed')) err.message += note;
        }
        throw err;
      }
      this.keyEpoch = epoch;
      this.keysByEpoch.set(epoch, encKey);
      let receipts;
      try {
        receipts = await this._publishWraps(epoch, lines);
      } catch (err) {
        const extra = { key_epoch: epoch, tx_hash: rotated.tx_hash, ...(change && { password_change: change }) };
        if (err && typeof err === 'object') err.details = { ...(err.details || {}), ...extra };
        throw err;
      }
      const advice = change
        ? ' held by the revoked member.'
        : '. If the owner password was shared, rotate the password or use a new wallet and Circle.';
      const pw = change && {
        password_rotated: true,
        password_tx: change.tx_hash,
        vault_tx: change.vault_tx,
        vault_v2: change.vault_v2
      };
      const head = { ok: true, key_epoch: epoch, revoked: revokeAddr || null, rewrapped_members: lines.length };
      const mode = { pq_mode: hybrid || lines.length ? 'hybrid-ecdh' : 'symmetric-only', tx_hash: rotated.tx_hash };
      const warn = revokeAddr && { warning: `Past data remains readable with old keys${advice}` };
      return { ...head, ...mode, rewrapped_tx: receipts[0] || null, rewrapped_txs: receipts, ...pw, ...warn };
    } finally {
      nextKek?.fill(0);
      for (const kek of oldKeks.values()) kek.fill(0);
    }
  }
  async changePassword(newPassword, opts = {}) {
    const { syncOnchainVault = 'auto', salt: givenSalt = '', kek: givenKek = null, skipSync = false } = opts;
    const { onPasswordCommitted = null } = opts;
    requirePassword(newPassword, 'new password must be at least 12 characters');
    if (!skipSync) {
      if (this.password) await this.syncKeys(this.password);
      else {
        const meta = await this._view('get_meta');
        const msg = 'workspace key epoch advanced. reopen before changing password';
        ensure(this.keyEpoch >= Number(meta?.key_epoch || 1), msg, ProtocolError);
      }
    }
    const salt = givenSalt || randomSaltHex(16);
    const [kek, lines] = [givenKek || (await derivePasswordKekAsync(newPassword, this.circleId, salt)), []];
    try {
      for (const [epoch, key] of this._allEpochKeys()) {
        const target = [newPassword, this.circleId, salt, epoch, kek];
        const wrap = await this._withEpochBundle(key, raw => wrapEpochWithPasswordAsync(raw, ...target));
        (await unwrapEpochWithPasswordAsync(wrap, ...target)).raw.fill(0);
        lines.push(`${epoch} ${wrap}`);
      }
    } finally {
      if (!givenKek) kek.fill(0);
    }
    const [current, vaultV2] = await Promise.all([
      this._view('get_vault', [this.signer.address]),
      createVaultV2Async(signerWallet(this.signer), newPassword)
    ]);
    const { tx_hash } = await this._write('update_pw_wraps', [salt, lines.join('\n'), '']);
    let persistError = '';
    if (typeof onPasswordCommitted === 'function') {
      try {
        await onPasswordCommitted({ tx_hash, rewrapped_epochs: lines.length, vault_v2: vaultV2 });
      } catch (err) {
        persistError = errorMessage(err);
      }
    }
    const syncVault = syncOnchainVault === true || (syncOnchainVault === 'auto' && current?.exists);
    let vaultTx = null;
    if (syncVault) {
      try {
        vaultTx = (await this._write('register_vault', [current?.handle || this.handle || 'owner', vaultV2])).tx_hash;
      } catch (err) {
        const prev = err?.details && typeof err.details === 'object' && !Array.isArray(err.details) ? err.details : {};
        const note = ` (workspace password already changed onchain, tx ${tx_hash})`;
        if (
          err &&
          typeof err === 'object' &&
          typeof err.message === 'string' &&
          !err.message.includes('password already changed')
        )
          err.message += note;
        throw Object.assign(err, {
          details: { ...prev, tx_hash, rewrapped_epochs: lines.length, vault_v2: vaultV2, password_committed: true }
        });
      }
    }
    this.password = newPassword;
    return {
      ok: true,
      rewrapped_epochs: lines.length,
      tx_hash,
      vault_tx: vaultTx,
      vault_v2: vaultV2,
      ...(persistError && { local_vault_error: persistError })
    };
  }
  async updateOwnProfile(profile) {
    const { address, privB64 } = this.signer;
    this._requireActiveKey();
    const [member, meta] = await Promise.all([this._read('get_member', [address]), this._read('get_meta')]);
    const hybrid = Boolean(member?.enc_pubkey) || Boolean(meta?.owner && meta.owner !== address);
    const pubKey = hybrid ? (await deriveP256FromSeed(privB64)).pubB64 : '';
    const sealed = this._seal('profile', { ...profile, updated_at: new Date().toISOString() }, address);
    ensure(sealed.length <= 2048, `profile is too large (${sealed.length} of 2048 bytes)`);
    const { tx_hash } = await this._write('set_profile', [pubKey, sealed]);
    return { ok: true, tx_hash };
  }
  _sibling(circleId, opts) {
    const { rpcUrl, network, ownerAddress, handle } = this;
    const peer = new this.constructor({ rpcUrl, network, ownerAddress, handle, circleId, ...opts });
    return Object.assign(peer, { rpc: this.rpc, signer: this.signer });
  }
  _withOwnerKey(epoch, purpose, kind, scope, use) {
    const aad = recordAad(this.circleId, epoch, kind, scope);
    return useAndWipe(ownerVaultKey(this.signer, this.circleId, epoch, purpose), key => use(key, aad));
  }
  async _requireVaultOwner() {
    const meta = await this._view('get_meta');
    const isOwner = Boolean(meta?.owner) && meta.owner === this.signer?.address;
    ensure(isOwner, 'only the Circle owner can manage the vault', AuthError);
  }
  _openOwnerRecord(raw, purpose) {
    const payload = purpose === 'meta' ? raw.meta_payload : raw.secret_payload;
    const epoch = parseE2E3(payload)?.epoch;
    ensure(epoch && this.keysByEpoch.has(epoch), 'unknown vault epoch', CryptoError);
    const scope = [raw.sec_tag, raw.kind, raw.policy, raw.rev].join(':');
    return this._withOwnerKey(epoch, purpose, `owner_${purpose}_v2`, scope, (key, aad) => {
      try {
        return decryptJsonE2E3(payload, new Map([[epoch, key]]), aad);
      } catch (err) {
        throw new CryptoError(LEGACY_RECORD, { cause: err });
      }
    });
  }
  _sealParentKeys(parent) {
    const keys = [...parent.keysByEpoch].map(([epoch, key]) => [epoch, key.toString('base64')]);
    const slotKey = parent.slotKey.toString('base64');
    const data = { circle: parent.circleId, slot_key: slotKey, keys: Object.fromEntries(keys) };
    const seal = (key, aad) => encryptJsonE2E3(key, 1, data, aad, { pad: false });
    return this._withOwnerKey(1, 'parent_keys', PARENT_KEYS, parent.circleId, seal);
  }
  _openParentKeys(capsule, parentId) {
    const open = (key, aad) => decryptJsonE2E3(capsule, new Map([[1, key]]), aad).data;
    const data = this._withOwnerKey(1, 'parent_keys', PARENT_KEYS, parentId, open);
    const valid = data?.circle === parentId && data.slot_key && data.keys && typeof data.keys === 'object';
    ensure(valid, 'parent key capsule does not match its circle', CryptoError);
    return data;
  }
  _adoptParentKeys({ keys, slot_key: slot }) {
    for (const [epoch, encoded] of Object.entries(keys)) {
      const key = Buffer.from(String(encoded), 'base64');
      if (Number(epoch) > 0 && key.length === 32) this.keysByEpoch.set(Number(epoch), key);
    }
    const slotKey = Buffer.from(String(slot), 'base64');
    if (slotKey.length === 32 && this.keysByEpoch.has(this.keyEpoch)) this.slotKey = slotKey;
  }
  async _createChild(childId, meta, members, password) {
    const { address, privB64 } = this.signer;
    const hybrid = members.some(m => m.addr === address && m.enc_pubkey);
    const ownerPub = hybrid ? (await deriveP256FromSeed(privB64)).pubB64 : '';
    const child = useAndWipe(crypto.randomBytes(32), key =>
      this._sibling(childId, { keysByEpoch: new Map([[1, key]]), slotKey: this.slotKey, password })
    );
    const { parent_owner_wrap: _older, ...info } = this._open('meta', meta.enc_meta).data;
    const full = { ...info, parent_owner_wrap: child._sealParentKeys(this) };
    const inline = Buffer.byteLength(JSON.stringify(full), 'utf8') <= INLINE_META_BYTES;
    const cleanProf = p => (p && typeof p === 'object' && !p.locked ? p : null);
    const ownerMember = members.find(m => m.addr === address);
    const ownerProfile = cleanProf(ownerMember?.profile) || { label: this.handle || 'owner' };
    const profile = child._seal('profile', ownerProfile, address);
    const recipients = members.filter(m => m.allowed && m.enc_pubkey);
    const salt = randomSaltHex(16);
    const { pwWrap, lines } = await child._withEpochBundle(child._requireActiveKey(), async raw => {
      const wrap = await wrapEpochWithPasswordAsync(raw, password, childId, salt, 1);
      return { pwWrap: wrap, lines: await child._memberWraps(recipients, raw, 1) };
    });
    const index = Number(meta.shard_index || 1) + 1;
    const encMeta = child._seal('meta', inline ? full : info);
    await child._write('init', [encMeta, salt, pwWrap, this.circleId, index, ownerPub, profile], 'child.init');
    for (const { addr, role, allowed, enc_pubkey: key, profile: mp } of members) {
      const vault = await this._read('get_vault', [addr]);
      if (addr === address && vault?.handle) child.handle = vault.handle;
      const profObj = addr === address ? ownerProfile : cleanProf(mp);
      const sealedProf = profObj ? child._seal('profile', profObj, addr) : '';
      const record = [addr, role, allowed ? 1 : 0, key || '', sealedProf, vault?.handle || '', vault?.vault || ''];
      await child._write('import_member', record, `import_member(${addr})`);
    }
    await child._publishWraps(1, lines);
    return { child, overflow: inline ? '' : full.parent_owner_wrap };
  }
}
