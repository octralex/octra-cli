import { setTimeout as sleep } from 'node:timers/promises';
import { assertOk, isShardLink, mapLimit, MODE_FIELDS, receipt, receiptValue, retryRead } from './client-base.js';
import { isDeepStrictEqual } from 'node:util';
import { ClientSecrets } from './client-secrets.js';
import { CIRCLE_RE, ensure, openVaultV2Async, parsePrivateJson } from './crypto-kdf.js';
import { AuthError, CryptoError, errorMessage, ProtocolError, RpcError, ValidationError } from './errors.js';
import { parseOctRaw } from './networks.js';
import { parseWasmUpgradePayload } from './rpc-signer.js';
const [MAX_SHARDS, PUBLIC_ONLY] = [64, 'rollover is currently supported only for public circles'];
const PUBLIC_CHILD = 'bundled spawn_next creates a public child circle';
const NO_WRITE_SEQ = 'rollover unsupported on source circle without write_seq guard: run "octra upgrade" first';
const LEGACY_ADVICE = 'Recover legacy records with "octra secret get <id> --legacy-recovery" and re-save them first.';
const MOVED = 'circle changed. reopen the original workspace before reading history.';
export const PUBLIC_MODES = { privacy_class: 'public', browser_mode: 'gateway_allowed', resource_mode: 'public_resources' };
const historySlot = circleId => `records/history/${circleId.toLowerCase()}`;
const reopenCommand = circleId => `run "octra set-read-only off --circle ${circleId} --rpc <original-rpc>"`;
class SealStateError extends ProtocolError {
  constructor(message, opts = {}) {
    super(message, opts);
    for (const k of ['tx_hash', 'state']) {
      const val = opts[k] || opts.cause?.[k] || opts.cause?.cause?.[k];
      if (val) this[k] = val;
    }
  }
}
export function isPublicCircleModes(info) {
  const mode = field => `${info?.[field] ?? ''}`.trim().toLowerCase();
  const matches = field => mode(field) === PUBLIC_MODES[field] || (field !== 'privacy_class' && !mode(field));
  return MODE_FIELDS.every(matches);
}
export class ClientRollover extends ClientSecrets {
  async _circleState(circleId, attempts = 3) {
    return retryRead(async () => {
      const meta = await this.rpc.viewJson(circleId, 'get_meta', [], this.signer);
      ensure(typeof meta?.read_only === 'boolean', 'incomplete metadata response', RpcError);
      return meta;
    }, attempts);
  }
  async _writeReadOnly(circleId, wanted) {
    let failure;
    for (let round = 0; round < 3; round++) {
      if (round) await sleep(50 * round);
      try {
        assertOk(await this.signer.circleCall(circleId, 'set_read_only', [wanted ? 1 : 0]), `set_read_only(${wanted ? 1 : 0})`);
        return { recovered: false };
      } catch (err) {
        failure = err;
      }
      try {
        if ((await this._circleState(circleId)).read_only === wanted) return { recovered: true };
      } catch (err) {
        failure = new RpcError(`${errorMessage(failure)} (state check failed: ${errorMessage(err)})`, { cause: failure });
      }
    }
    throw failure;
  }
  async setReadOnly(flag) {
    const { recovered } = await this._writeReadOnly(this.circleId, Boolean(flag));
    return { ok: true, circle_id: this.circleId, read_only: Boolean(flag), recovered };
  }
  async upgradeProgram(wasmInput) {
    const res = await this.signer.upgradeProgram(this.circleId, parseWasmUpgradePayload(wasmInput));
    return receipt(assertOk(res, 'circle_program_update'), { circle_id: this.circleId });
  }
  async withdrawOct(toAddr, amountOct, isRaw = false) {
    ensure(CIRCLE_RE.test(toAddr || ''), 'valid recipient oct... address required');
    const raw = parseOctRaw(amountOct, isRaw);
    ensure(BigInt(raw) > 0n, 'withdraw amount must be greater than zero');
    return receipt(assertOk(await this.signer.transferOct(toAddr, raw), 'withdraw'), { to: toAddr, amount_raw: raw });
  }
  async _requirePublicSource() {
    const { circleId, privacyClass: cached } = this;
    ensure(!cached || cached === 'public', `${PUBLIC_ONLY} (source circle is ${cached}). ${PUBLIC_CHILD}`);
    const sealed = this.rpc._authCircles.has(circleId);
    ensure(!sealed, `${PUBLIC_ONLY} (source circle requires signed view auth). ${PUBLIC_CHILD}`);
    let modes;
    try {
      modes = await this._refreshPrivacy();
    } catch (err) {
      this.privacyError = errorMessage(err);
      const reason = `unable to verify that source circle ${circleId} is public (${this.privacyError})`;
      throw new RpcError(`rollover refused: ${reason}. ${PUBLIC_CHILD}`, { cause: err });
    }
    const mode = MODE_FIELDS.map(field => modes[field] || 'unreported').join('/');
    const downgrade = `rollover refused: source circle mode (${mode}) would downgrade to a public child circle`;
    ensure(isPublicCircleModes(modes), downgrade);
  }
  async _completeRoster(meta) {
    const { members } = await this.listAllMembers();
    const expected = Number(meta.indexed_members || meta.member_count || members.length);
    const missing = `rollover refused: incomplete member roster (${members.length} of ${expected})`;
    ensure(members.length >= expected, missing, ProtocolError);
    return members;
  }
  async _ownerSecrets() {
    const { items } = await this._collectSecrets({ includeArchived: true, strict: true });
    const loaded = await mapLimit(items.reverse(), 8, async ({ sid }) => {
      const secret = await this.getSecret(sid);
      ensure(secret, `missing secret #${sid}`, ProtocolError);
      return secret;
    });
    return loaded.filter(s => !s.archived || String(s.value || '').trim() || Object.keys(s.env || {}).length);
  }
  async _requireReadableRecords(source) {
    const refusal = err => `rollover refused before locking parent: ${errorMessage(err)}`;
    try {
      this._open('meta', source.enc_meta);
    } catch (err) {
      throw new CryptoError(`${refusal(err)}. The workspace metadata cannot be opened.`, { cause: err });
    }
    try {
      await this._ownerSecrets();
      let idx = 0;
      for (const { hid } of await this._activeHandoffs()) {
        const full = await this.getHandoff(hid, true, true);
        ensure(full && !full.locked && !full.result?.locked, `handoff #${hid} or its result is locked`, CryptoError);
        for (const note of full.timeline) {
          ensure(!note.locked, `handoff #${hid} note is locked`, CryptoError);
          this._sealHandoffNote(idx + 1, note, note, `handoff #${hid}: `);
        }
        idx++;
      }
    } catch (err) {
      if (err instanceof CryptoError) throw new CryptoError(`${refusal(err)}. ${LEGACY_ADVICE}`, { cause: err });
      const Ctor = err instanceof ValidationError ? ValidationError : err instanceof ProtocolError ? ProtocolError : RpcError;
      throw new Ctor(refusal(err), { cause: err });
    }
  }
  async _copySecrets(child) {
    const secrets = await this._ownerSecrets();
    for (const s of secrets) await child.putSecret({ ...s, rpcUrl: s.rpc_url, archive: Boolean(s.archived), expectedRev: 0 });
    const same = (copy, s) =>
      ['kind', 'policy', 'chain', 'address', 'rpc_url', 'value'].every(f => copy?.[f] === s[f]) &&
      isDeepStrictEqual(copy?.env ?? null, s.env ?? null) &&
      isDeepStrictEqual(copy?.extra ?? null, s.extra ?? null);
    const verify = () =>
      mapLimit(secrets, 8, async s =>
        ensure(
          same(await child.getSecret(s.name), s),
          `child secret parity mismatch for "${s.name}" before sealing parent`,
          ProtocolError
        )
      );
    return { count: secrets.length, verify };
  }
  async _verifyChild(child, meta, members, password) {
    const { address } = this.signer;
    const state = await child._readMeta();
    const linked = state?.initialized && state.owner === address && state.prev_circle === this.circleId;
    ensure(linked, 'child circle metadata parity check failed before sealing parent', ProtocolError);
    const found = Number(state.indexed_members || 0);
    ensure(found >= members.length, `child member parity failed (${found} < ${members.length})`, ProtocolError);
    const childMembers = new Map((await child.listAllMembers()).members.map(m => [m.addr, m]));
    for (const m of members) {
      if (!m.profile || m.profile.locked) continue;
      const copied = childMembers.get(m.addr)?.profile;
      ensure(isDeepStrictEqual(copied, m.profile), `child profile parity mismatch for ${m.addr}`, ProtocolError);
    }
    if ((await this._read('get_vault', [address]))?.exists) {
      const vault = await child._read('get_vault', [child.handle || address]);
      const opens = vault?.exists && (await openVaultV2Async(vault.vault, password)).address === address;
      ensure(opens, 'child owner vault verification failed before sealing parent', CryptoError);
    }
    await child._checkPassword(password);
    const capsule = child._openParentKeys(await child._readParentCapsule(state), this.circleId);
    for (let ep = 1; ep <= Number(meta.key_epoch || 1); ep++)
      ensure(capsule.keys[String(ep)], `child parent-history key capsule missing epoch ${ep} before sealing parent`, CryptoError);
  }
  async _copyToChild(codeB64, password) {
    const meta = await this._readMeta();
    const members = await this._completeRoster(meta);
    const childId = receiptValue(await this._write('spawn_next', [codeB64]), 'ShardSpawned');
    ensure(CIRCLE_RE.test(childId), `invalid spawned circle id: ${childId}`, ProtocolError);
    const { child, overflow } = await this._createChild(childId, meta, members, password);
    if (overflow) {
      const history = { slot: historySlot(this.circleId), title: 'parent history keys', agent: 'owner' };
      const body = JSON.stringify({ parent_owner_wrap: overflow });
      await child.putContext({ ...history, body, tags: ['system', 'history'], archive: true, expectedRev: 0 });
    }
    const active = await this._activeHandoffs();
    const [contexts, secrets] = [await this._copyContexts(child, active), await this._copySecrets(child)];
    const handoffs = await this._copyHandoffs(child, active, contexts.cids);
    await this._verifyChild(child, meta, members, password);
    for (const copied of [contexts, secrets, handoffs]) await copied.verify();
    const counts = { migrated_members: members.length, migrated_contexts: contexts.count };
    const moved = { ...counts, migrated_handoffs: handoffs.count, migrated_secrets: secrets.count };
    return { child, moved, seq: Number(meta.write_seq) };
  }
  async _sealParent(childId, seq) {
    const parentId = this.circleId;
    let failure;
    try {
      return await this._write('seal_next', [childId, seq]);
    } catch (err) {
      const stale = 'rollover aborted: source state changed before seal (stale revision, WASM 232)';
      failure = /\b232\b/.test(errorMessage(err)) ? new ProtocolError(stale, { cause: err }) : err;
    }
    const definiteReject = failure instanceof ProtocolError || failure?.state === 'failed';
    let state;
    try {
      state = await this._circleState(parentId, 6);
    } catch (err) {
      const msg = `Could not confirm whether parent ${parentId} sealed to ${childId} (${errorMessage(err)})`;
      const rec = `Recovery: if sealed to ${childId}, ${reopenCommand(childId)}`;
      throw new SealStateError(`${errorMessage(failure)}. ${msg}. ${rec}`, { cause: failure });
    }
    if (!state.archived) {
      if (definiteReject) throw failure;
      const msg = `Seal transaction for parent ${parentId} to ${childId} has not settled and may still land`;
      const rec = `Recovery: verify receipt before reopening (${reopenCommand(parentId)} if unsealed, or ${reopenCommand(childId)} if sealed)`;
      throw new SealStateError(`${errorMessage(failure)}. ${msg}. ${rec}`, { cause: failure });
    }
    const taken = `parent ${parentId} was already sealed to ${state.next_circle} instead of ${childId}`;
    if (state.next_circle !== childId) throw new SealStateError(taken, { cause: failure });
    return state;
  }
  async _reopen(circleId, problem) {
    try {
      await this._writeReadOnly(circleId, false);
    } catch (err) {
      throw new RpcError(`${problem} (${errorMessage(err)}). Recovery: ${reopenCommand(circleId)}`, { cause: err });
    }
  }
  async _restoreParent(parentId, failure) {
    let [state, unread] = [{ read_only: true, archived: false }, ''];
    try {
      state = await this._circleState(parentId);
    } catch (stateErr) {
      unread = `. Its state could not be read (${errorMessage(stateErr)})`;
    }
    if (state.read_only && !state.archived)
      await this._reopen(parentId, `${errorMessage(failure)}${unread}. Failed to restore parent ${parentId} read_only=false`);
  }
  async rollover(wasmInput, password = this.password) {
    const { codeB64 } = parseWasmUpgradePayload(wasmInput);
    ensure(password, 'password required for shard rollover');
    await this._requirePublicSource();
    const parentId = this.circleId;
    const source = await this._readMeta();
    ensure(source.owner === this.signer.address, 'only owner can rollover', AuthError);
    ensure(!source.archived, 'source circle is already archived', ProtocolError);
    ensure((source.write_seq ?? null) !== null, NO_WRITE_SEQ, ProtocolError);
    await this._completeRoster(source);
    await this._requireReadableRecords(source);
    const keks = new Map();
    try {
      await this._checkPassword(password, keks);
      await this.syncKeys(password, { keks });
    } finally {
      for (const kek of keks.values()) kek.fill(0);
    }
    const wasOpen = !source.read_only;
    let copy;
    try {
      if (wasOpen) await this._writeReadOnly(parentId, true);
      copy = await this._copyToChild(codeB64, password);
      await this._sealParent(copy.child.circleId, copy.seq);
    } catch (err) {
      if (wasOpen && !(err instanceof SealStateError)) await this._restoreParent(parentId, err);
      throw err;
    }
    const { circleId, keysByEpoch } = copy.child;
    const prevChain = Array.isArray(this.shardChain) && this.shardChain.length ? this.shardChain : [parentId];
    const shardChain = prevChain.at(-1) === circleId ? prevChain : [...prevChain, circleId];
    Object.assign(this, { circleId, shardChain, keysByEpoch, keyEpoch: 1, privacyClass: 'public', privacyError: '' });
    this.circleModes = { ...PUBLIC_MODES };
    if (wasOpen) await this._reopen(circleId, `rollover sealed parent ${parentId} to ${circleId}, but activating child failed`);
    return { ok: true, prev_circle: parentId, next_circle: circleId, ...copy.moved };
  }
  async _readParentCapsule({ prev_circle: parentId, enc_meta: payload }) {
    const embedded = this._open('meta', payload).data?.parent_owner_wrap;
    if (embedded) return embedded;
    const stored = await this.getContext(historySlot(parentId));
    return stored?.body ? parsePrivateJson(stored.body, 'invalid parent key capsule')?.parent_owner_wrap || '' : '';
  }
  async _openAncestor(child, childMeta, parentId, meta, allowUnsignedLegacy) {
    const parent = this._sibling(parentId, { keyEpoch: meta.key_epoch });
    const owned = meta.owner === this.signer.address;
    const failures = [];
    let wraps = null;
    const attempt = async open => {
      if (parent.slotKey && parent.keysByEpoch.size >= parent.keyEpoch) return;
      try {
        failures.push(await open());
      } catch (err) {
        failures.push(errorMessage(err));
      }
    };
    const withWraps = async open => {
      wraps ||= await parent._fetchEpochKeys();
      return open({ ...wraps, salt: wraps.salt || meta.salt });
    };
    if (owned) {
      await attempt(async () => {
        const capsule = await child._readParentCapsule(childMeta);
        if (capsule) parent._adoptParentKeys(child._openParentKeys(capsule, parentId));
      });
      if (this.password) await attempt(() => withWraps(found => parent._loadPasswordKeys(found, this.password)));
    }
    await attempt(() => withWraps(found => parent._loadMemberKeys(found, allowUnsignedLegacy)));
    const reasons = failures.filter(Boolean).join(', ');
    const unopened = `cannot open this part of the workspace history${reasons && ` (${reasons})`}`;
    ensure(parent.slotKey?.equals(this.slotKey), unopened, CryptoError);
    return parent;
  }
  async *_walkShardsRaw() {
    let [circle, meta] = [this.circleId, await this._readMeta(this.circleId)];
    ensure(meta?.initialized && !meta.archived && !meta.next_circle, MOVED, ProtocolError);
    const seen = new Set();
    for (;;) {
      seen.add(circle);
      const links = { previous: meta.prev_circle || '', next: meta.next_circle || '', bytes: Number(meta.kv_bytes) };
      const shard = { circle, index: Number(meta.shard_index), archived: Boolean(meta.archived), ...links };
      yield { shard, meta };
      const parentId = meta.prev_circle;
      if (!parentId) return;
      const valid = CIRCLE_RE.test(parentId) && !seen.has(parentId) && seen.size < MAX_SHARDS;
      ensure(valid, 'invalid or incomplete circle history', ProtocolError);
      const before = await this._readMeta(parentId);
      const okLink = before?.initialized && isShardLink({ circle: parentId, meta: before }, { circle, meta });
      ensure(okLink, 'could not verify the previous circle link', ProtocolError);
      [circle, meta] = [parentId, before];
    }
  }
  async *walkMetaHistory() {
    for await (const { shard } of this._walkShardsRaw()) yield Object.freeze(shard);
  }
  async *workspaceHistory({ allowUnsignedLegacy } = {}) {
    let [source, prevMeta] = [this, null];
    for await (const { shard, meta } of this._walkShardsRaw()) {
      const legacy = allowUnsignedLegacy ?? Boolean(meta.archived);
      if (prevMeta) source = await this._openAncestor(source, prevMeta, shard.circle, meta, legacy);
      const current = source;
      const get = { getContext: s => current.getContext(s), getHandoff: id => current.getHandoff(id, true, true) };
      const list = {
        listHandoffs: o => current.listHandoffs({ ...o, strict: true }),
        listContexts: o => current.listContexts({ ...o, strict: true })
      };
      const sec = { getSecret: id => current.getSecret(id), listSecrets: o => current.listSecrets(o) };
      const listHeaders = async () =>
        (await current._collectContexts({ includeArchived: true, strict: true, mode: 'headers' })).items;
      yield Object.freeze({ ...shard, ...get, ...list, ...sec, listHeaders });
      prevMeta = meta;
    }
  }
}
