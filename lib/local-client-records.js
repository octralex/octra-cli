import { canonicalAgent, CHAT_SESSION_SLOT } from './agent-names.js';
import { parsePriorityName, parseSecretKind, parseSecretPolicy, parseStatusName, PRIORITY_NAMES } from './client-base.js';
import { SECRET_KINDS, SECRET_POLICIES, STATUS_NAMES } from './client-base.js';
import { pageWindow, toArray, toList } from './client-contexts.js';
import { computeSecretTag, computeSlotTag, normalizeSlotName } from './crypto-e2e.js';
import { ensure, sha256Hex, useAndWipe } from './crypto-kdf.js';
import { AuthError, ProtocolError } from './errors.js';
import { LocalClientOps } from './local-client-ops.js';
import { assertSealedSize, LOCAL_CAPS, MAX_LOCAL_CONTEXT_BODY_BYTES } from './local-store-format.js';
import { openLocalSecretValue, sealLocalSecretValue } from './local-store-format.js';
import { normalizeChain } from './wallets-rpc.js';
import { isPrimaryWalletAlias } from './wallets.js';
const WALLET_KIND = SECRET_KINDS.indexOf('wallet');
const CLOSED_CODES = [STATUS_NAMES.indexOf('done'), STATUS_NAMES.indexOf('cancelled')];
const HIDDEN_SLOTS = /^records\/(git|history)\//;
const LINK_FIELDS = ['ctxSlot', 'ctx_slot', 'ctxSlots', 'ctx_slots'];
const RESERVED_WALLET = 'this name identifies the primary octra wallet. choose a different wallet name.';
const withSeed = (signer, fn) => useAndWipe(Buffer.from(signer.privB64, 'base64'), fn);
function normId(raw, label) {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  ensure(Number.isSafeInteger(n) && n > 0, `invalid ${label}: ${raw}`);
  return n;
}
function checkHandoffStatus(code, h, nowMs) {
  const expired = h.status_code === 1 && Number(h.lease_until_ms || 0) <= nowMs;
  if (code < 0) return true;
  return code === 0 ? h.status_code === 0 || expired : h.status_code === code && !(code === 1 && expired);
}
function checkExpectedRev(expectedRev, curRev, label) {
  if (expectedRev === null || expectedRev === undefined || Number(expectedRev) < 0 || curRev === Number(expectedRev)) return;
  const err = new ProtocolError(`${label} revision mismatch (expected ${expectedRev}, current ${curRev})`);
  throw Object.assign(err, { current_rev: curRev });
}
function formatHandoff(h, nowMs, key_epoch) {
  const status = STATUS_NAMES[h.status_code] || String(h.status_code);
  const priority = PRIORITY_NAMES[h.priority_code] || 'normal';
  const lease_expired = h.status_code === 1 && Number(h.lease_until_ms || 0) <= nowMs;
  return { ...h, status, priority, private: Boolean(h.private || h.to_agent === 'local'), lease_expired, key_epoch };
}
export class LocalClientRecords extends LocalClientOps {
  preflightContextWrite({ slot, title = '', body = '', summary = '', tags = [], agent = '' }) {
    const [name, text] = [normalizeSlotName(slot), String(body ?? '')];
    ensure(typeof text.isWellFormed !== 'function' || text.isWellFormed(), 'context body contains invalid UTF-16 surrogates');
    const bytes = Buffer.byteLength(text, 'utf8');
    ensure(bytes <= MAX_LOCAL_CONTEXT_BODY_BYTES, `context body exceeds ${MAX_LOCAL_CONTEXT_BODY_BYTES} bytes`);
    const sum = summary || text.slice(0, 180).replace(/\s+/g, ' ').trim();
    const head = { slot: name, title: title || name, summary: sum, tags: toList(tags), agent: agent || this.handle || 'cli' };
    const blobIds = Array(Math.ceil(bytes / 12000)).fill(0xffffffff);
    const tail = { body: '', blob_ids: blobIds, sha256: sha256Hex(text), bytes, updated_at: new Date().toISOString() };
    const envelope_chars = assertSealedSize({ ...head, ...tail }, LOCAL_CAPS.contextMeta, 'context record', this.keyEpoch);
    const inline = bytes <= 14000;
    return { inline, body_bytes: bytes, envelope_chars, blob_writes: inline ? 0 : Math.ceil(bytes / 12000), total_writes: 1 };
  }
  async putContext(opts) {
    const { slot, title = '', body = '', summary = '', tags = [], agent = '', expectedRev = null } = opts;
    const { pin = false, archive = false } = opts;
    const [name, text] = [normalizeSlotName(slot), String(body ?? '')];
    const [slotTag, bytes] = [computeSlotTag(this.slotKey, name), Buffer.byteLength(text, 'utf8')];
    this.preflightContextWrite({ slot: name, title, body: text, summary, tags, agent });
    return this._mutate(s => {
      const idx = s.contexts.findIndex(c => c.slot === name);
      const [cur, now] = [idx >= 0 ? s.contexts[idx] : null, Date.now()];
      const curRev = Number(cur?.rev || 0);
      checkExpectedRev(expectedRev, curRev, 'context');
      const sum = summary || text.slice(0, 180).replace(/\s+/g, ' ').trim();
      const ids = { cid: cur ? cur.cid : s.next_cid++, rev: curRev + 1, slot: name, slot_tag: slotTag };
      const head = { title: title || name, summary: sum, tags: toList(tags), agent: agent || this.handle || 'cli' };
      const data = { body: text, bytes, sha256: sha256Hex(text), pinned: Boolean(pin), archived: Boolean(archive), blob_ids: [] };
      const audit = { created: cur ? cur.created : now, updated: now, updated_at: new Date(now).toISOString() };
      const who = { author: cur ? cur.author : this.signer.address, last_editor: this.signer.address, key_epoch: this.keyEpoch };
      const rec = { ...ids, ...head, ...data, ...audit, ...who };
      if (idx >= 0) s.contexts[idx] = rec;
      else s.contexts.push(rec);
      return { result: { ok: true, cid: rec.cid, rev: rec.rev, slot: name, slot_tag: slotTag, blob_ids: [] } };
    });
  }
  async getRawContext(slotOrCid, { cidFallback = true } = {}) {
    const ref = String(slotOrCid ?? '').trim();
    if (!ref) return null;
    const s = this._ensureFresh();
    if (typeof slotOrCid !== 'number') {
      const bySlot = s.contexts.find(c => c.slot === normalizeSlotName(ref));
      if (bySlot || !cidFallback || !/^\d+$/.test(ref)) return bySlot ? { ...bySlot } : null;
    }
    const found = s.contexts.find(c => c.cid === Number(ref));
    return found ? { ...found } : null;
  }
  async getContext(slotOrCid, opts = {}) {
    const rec = await this.getRawContext(slotOrCid, opts);
    return !rec ? null : opts.mode === 'headers' ? (({ body: _b, ...head }) => head)(rec) : rec;
  }
  async listContexts({ page = 1, limit = 25, includeArchived = false, filter = null } = {}) {
    const { start, end, ...view } = pageWindow(page, limit, 25);
    const keep = c => (includeArchived || !c.archived) && !HIDDEN_SLOTS.test(c.slot) && c.slot !== CHAT_SESSION_SLOT;
    const items = this._ensureFresh()
      .contexts.filter(c => keep(c) && (!filter || filter(c)))
      .map(c => ({ ...c }));
    items.sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(b.updated || 0) - Number(a.updated || 0));
    return { total: items.length, ...view, truncated: end < items.length, contexts: items.slice(start, end) };
  }
  async clearChatContext({ agent = this.handle || 'owner', note = 'started fresh chat context' } = {}) {
    const rev = Number((await this.getRawContext(CHAT_SESSION_SLOT))?.rev || 0);
    const session = { session_epoch: rev + 1, cleared_at: new Date().toISOString() };
    const body = JSON.stringify({ ...session, cleared_by: agent, note }, null, 2);
    const marker = { slot: CHAT_SESSION_SLOT, title: 'Shared Chat Session Boundary', tags: ['chat', 'session'], body };
    return { ...(await this.putContext({ ...marker, expectedRev: rev, agent })), ...session };
  }
  async createHandoff(opts) {
    const { toAgent = 'any', title, summary = '', body = '', ctxCid = 0, priority = 'normal', isPrivate = false } = opts;
    ensure(String(title || '').trim(), 'handoff title required');
    const recipient = canonicalAgent(toAgent) || 'any';
    const ctxSlots = [...new Set(LINK_FIELDS.flatMap(f => toList(opts[f])).map(s => normalizeSlotName(s)))];
    const [code, now, priv] = [parsePriorityName(priority), Date.now(), Boolean(isPrivate || recipient === 'local')];
    const head = { author: this.signer.address, from_agent: opts.fromAgent || this.handle || 'cli', to_agent: recipient };
    const text = { title: String(title).trim(), summary: String(summary).trim(), body: String(body) };
    const lists = { next_steps: toList(opts.nextSteps, '\n'), refs: toList(opts.refs), ctx_slots: ctxSlots };
    const payloadObj = { ...head, ...text, ...lists, ...(priv && { private: true }), created_at: new Date(now).toISOString() };
    assertSealedSize(payloadObj, LOCAL_CAPS.handoff, 'handoff payload', this.keyEpoch);
    return this._mutate(s => {
      let cid = Number(ctxCid || 0);
      for (const slot of ctxSlots) if (!cid) cid = Number(s.contexts.find(c => c.slot === slot)?.cid || 0);
      const hid = s.next_hid++;
      const st = { status_code: 0, priority_code: code, ctx_cid: cid, notes: 0, lease_until: 0, lease_until_ms: 0 };
      const tail = { created: now, updated: now, claimer: '', result: null, timeline: [] };
      s.handoffs.push({ hid, ...st, ...tail, ...payloadObj });
      return { result: { ok: true, hid, priority: PRIORITY_NAMES[code], ctx_cid: cid } };
    });
  }
  async getHandoff(hid, includeNotes = true) {
    const raw = this._ensureFresh().handoffs.find(h => h.hid === normId(hid, 'handoff id'));
    if (!raw) return null;
    const out = formatHandoff(raw, Date.now(), this.keyEpoch);
    return includeNotes ? { ...out, timeline: toArray(raw.timeline).map(n => ({ ...n })) } : (({ timeline: _t, ...h }) => h)(out);
  }
  async listHandoffs({ status = 'all', toAgent = '', page = 1, limit = 25 } = {}) {
    const [code, nowMs, { start, end, ...view }] = [parseStatusName(status), Date.now(), pageWindow(page, limit, 25)];
    const wanted = toAgent ? String(canonicalAgent(toAgent)).toLowerCase() : '';
    const keep = h =>
      checkHandoffStatus(code, h, nowMs) && (!wanted || [wanted, 'any'].includes(String(h.to_agent).toLowerCase()));
    const items = [...this._ensureFresh().handoffs]
      .reverse()
      .filter(keep)
      .map(h => formatHandoff(h, nowMs, this.keyEpoch));
    const tail = { epoch: this.keyEpoch, truncated: end < items.length, next_cursor: 0, handoffs: items.slice(start, end) };
    return { total: items.length, ...view, ...tail };
  }
  async claimHandoff(hid, { lease = 300, agent = '', note = '' } = {}) {
    const [id, body, leaseSec] = [normId(hid, 'handoff id'), String(note || '').trim(), Number(lease ?? 300)];
    ensure(Number.isFinite(leaseSec) && leaseSec >= 1 && leaseSec <= 86400 * 30, 'invalid lease duration');
    const claimAgent = agent || this.handle || 'cli';
    return this._mutate(s => {
      const [now, h] = [Date.now(), s.handoffs.find(x => x.hid === id)];
      const createdAt = new Date(now).toISOString();
      if (body) {
        const prov = { refs: [], source_author: this.signer.address, source_created: now, created_at: createdAt };
        assertSealedSize(
          { kind: 'claim', agent: claimAgent, body, ...prov },
          LOCAL_CAPS.handoffNote,
          'handoff note',
          this.keyEpoch
        );
      }
      ensure(h, `handoff #${id} not found`);
      const canClaim = h.status_code === 0 || (h.status_code === 1 && Number(h.lease_until_ms || 0) <= now);
      ensure(canClaim, `handoff #${id} cannot be claimed`, ProtocolError);
      const leaseUntilMs = now + Math.floor(leaseSec) * 1000;
      const claim = { status_code: 1, claimer: agent || this.handle || this.signer.address, lease_until_ms: leaseUntilMs };
      Object.assign(h, claim, { lease_until: Math.floor(leaseUntilMs / 1000), updated: now });
      if (body) {
        const entry = { seq: h.timeline.length + 1, created: now, author: this.signer.address, kind: 'claim', agent: claimAgent };
        h.timeline.push({ ...entry, body, created_at: createdAt });
        h.notes = h.timeline.length;
      }
      return { result: { ok: true, hid: id, lease_until: h.lease_until, lease_until_ms: h.lease_until_ms } };
    });
  }
  async addHandoffNote(hid, { agent = '', body = '', refs = [] } = {}) {
    const [id, now, refList, who] = [normId(hid, 'handoff id'), Date.now(), toList(refs), agent || this.handle || 'cli'];
    ensure(String(body || '').trim(), 'note body required');
    const createdAt = new Date(now).toISOString();
    const prov = { source_author: this.signer.address, source_created: now, created_at: createdAt };
    assertSealedSize(
      { agent: who, body: String(body), refs: refList, ...prov },
      LOCAL_CAPS.handoffNote,
      'handoff note',
      this.keyEpoch
    );
    return this._mutate(s => {
      const h = s.handoffs.find(x => x.hid === id);
      ensure(h, `handoff #${id} not found`);
      const seq = h.timeline.length + 1;
      const entry = { seq, created: now, author: this.signer.address, agent: who, body: String(body), refs: refList };
      h.timeline.push({ ...entry, created_at: createdAt });
      Object.assign(h, { notes: h.timeline.length, updated: now });
      return { result: { ok: true, hid: id, seq } };
    });
  }
  async updateHandoffStatus(hid, status, { agent = '', summary = '', body = '', refs = [] } = {}) {
    const [id, code, now] = [normId(hid, 'handoff id'), status === 'release' ? 0 : parseStatusName(status), Date.now()];
    ensure(code === 0 || CLOSED_CODES.includes(code), 'status must be release (0), done (2), or cancelled (3)');
    const text = { agent: agent || this.handle || 'cli', summary: String(summary || ''), body: String(body || '') };
    const resObj = { ...text, refs: toList(refs), completed_at: new Date(now).toISOString() };
    const hasResult = Boolean(resObj.summary || resObj.body || resObj.refs.length);
    if (hasResult) assertSealedSize(resObj, LOCAL_CAPS.handoffResult, 'handoff result', this.keyEpoch);
    return this._mutate(s => {
      const h = s.handoffs.find(x => x.hid === id);
      ensure(h, `handoff #${id} not found`);
      h.status_code = code;
      if (code === 0) Object.assign(h, { claimer: '', lease_until: 0, lease_until_ms: 0 });
      if (hasResult) h.result = resObj;
      h.updated = now;
      return { result: { ok: true, hid: id, status: STATUS_NAMES[code] } };
    });
  }
  async putSecret(opts) {
    const { name, kind = 'secret', policy = 'owner-only', value = '', env = null, archive = false } = opts;
    const { chain = '', address = '', rpcUrl = '', extra = null, expectedRev = null } = opts;
    const [normName, kindCode] = [normalizeSlotName(name), parseSecretKind(kind)];
    ensure(kindCode >= 0, 'secret kind required (secret, env, wallet, ssh_key)');
    const isWallet = kindCode === WALLET_KIND;
    ensure(!isWallet || archive || !isPrimaryWalletAlias(normName), RESERVED_WALLET);
    const [policyCode, tag] = [isWallet ? 0 : parseSecretPolicy(policy), computeSecretTag(this.slotKey, normName)];
    const ch = isWallet ? normalizeChain(chain) : null;
    ensure(!ch || ch.validateAddress(address), `invalid ${ch?.id} wallet address: ${address}`);
    const [envMap, updated] = [env && typeof env === 'object' ? env : null, new Date().toISOString()];
    const base = { name: normName, description: String(opts.description || ''), tags: toList(opts.tags) };
    const net = {
      chain: ch ? ch.id : String(chain || ''),
      address: String(address || ''),
      rpc_url: String(rpcUrl || ch?.default_rpc || '')
    };
    const flags = { has_signer: isWallet && Boolean(String(value ?? '').trim()), env_keys: Object.keys(envMap || {}) };
    const metaCheck = { ...base, ...net, ...flags, archived: Boolean(archive), updated_at: updated };
    assertSealedSize(metaCheck, LOCAL_CAPS.secretMeta, 'vault metadata', this.keyEpoch);
    const secretContent = { value: String(value ?? ''), env: envMap, extra: extra || null, updated_at: updated };
    assertSealedSize(
      { ...secretContent, meta_hash: '0'.repeat(64) },
      LOCAL_CAPS.secretValue,
      'vault secret payload',
      this.keyEpoch
    );
    return this._mutate(s => {
      const idx = s.secrets.findIndex(x => x.name === normName);
      const cur = idx >= 0 ? s.secrets[idx] : null;
      ensure(!cur || cur.kind_code === kindCode, 'vault record has a different kind', ProtocolError);
      const [curRev, now] = [Number(cur?.rev || 0), Date.now()];
      checkExpectedRev(expectedRev, curRev, 'secret');
      const ids = {
        sid: cur ? cur.sid : s.next_sid++,
        rev: curRev + 1,
        sec_tag: tag,
        kind: SECRET_KINDS[kindCode],
        kind_code: kindCode
      };
      const pol = {
        policy: SECRET_POLICIES[policyCode],
        policy_code: policyCode,
        created: cur ? cur.created : now,
        updated: now
      };
      const who = { author: cur ? cur.author : this.signer.address, last_editor: this.signer.address, key_epoch: this.keyEpoch };
      const rec = { ...ids, ...pol, ...who, ...metaCheck };
      const seal = seed => sealLocalSecretValue(seed, this.vaultSalt, this.workspaceId, this.keyEpoch, rec, secretContent);
      rec.enc_value = withSeed(this.signer, seal);
      if (idx >= 0) s.secrets[idx] = rec;
      else s.secrets.push(rec);
      const target = { ...(rec.chain && { chain: rec.chain }), ...(rec.address && { address: rec.address }) };
      return { result: { ok: true, sid: rec.sid, rev: rec.rev, name: normName, kind: rec.kind, policy: rec.policy, ...target } };
    });
  }
  async listSecrets({ page = 1, limit = 30, includeArchived = false, kind = 'all' } = {}) {
    const [code, { start, end, ...view }] = [parseSecretKind(kind), pageWindow(page, limit, 30)];
    const items = this._ensureFresh()
      .secrets.filter(r => (includeArchived || !r.archived) && (code < 0 || r.kind_code === code))
      .map(({ enc_value: _v, ...meta }) => ({ ...meta }));
    return { total: items.length, ...view, truncated: end < items.length, secrets: items.slice(start, end) };
  }
  async getSecret(nameOrSid, { callerRole = 'owner', metaOnly = false } = {}) {
    ensure(['owner', 'env', 'agent'].includes(callerRole), 'access denied: invalid vault role', AuthError);
    const ref = String(nameOrSid ?? '').trim();
    if (!ref) return null;
    const s = this._ensureFresh();
    let rec = typeof nameOrSid !== 'number' ? s.secrets.find(x => x.name === normalizeSlotName(ref)) : null;
    if (!rec && /^\d+$/.test(ref)) rec = s.secrets.find(x => x.sid === Number(ref));
    if (!rec) return null;
    ensure(!(callerRole !== 'owner' && (rec.kind === 'wallet' || rec.archived)), 'access denied: protected record', AuthError);
    const denied = `access denied: secret "${rec.name}" has policy "${rec.policy}"`;
    ensure(callerRole !== 'agent' || rec.policy === 'agent-readable', denied, AuthError);
    ensure(callerRole !== 'env' || rec.policy !== 'owner-only', denied, AuthError);
    const { enc_value, ...meta } = rec;
    if (metaOnly) return { ...meta };
    const open = seed => openLocalSecretValue(seed, this.vaultSalt, this.workspaceId, this.keyEpoch, rec, enc_value);
    const content = withSeed(this.signer, open);
    return { ...meta, value: content?.value ?? '', env: content?.env ?? null, extra: content?.extra ?? null };
  }
}
