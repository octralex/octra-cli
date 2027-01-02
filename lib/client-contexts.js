import { assertOk, collectPages, mapLimit, pick, receipt, receiptValue, retryRead } from './client-base.js';
import { CHAT_SESSION_SLOT, INLINE_CONTEXT_BODY_LIMIT, MAX_INLINE_CONTEXT_CIPHERTEXT } from './client-base.js';
import { isChatSyncSlot, splitUtf8ByByteBudget, texts } from './client-base.js';
import { ClientKeys } from './client-keys.js';
import { computeSlotTag, decryptE2E3, encryptE2E3, encryptJsonE2E3, normalizeSlotName, recordAad } from './crypto-e2e.js';
import { ensure, sha256Hex } from './crypto-kdf.js';
import { errorMessage, ProtocolError } from './errors.js';
import { AGENTS_PLAYBOOK_SLOT } from './playbook.js';
const [MAX_CONTEXT_PAYLOAD, MAX_BLOB_ID] = [24576, 0xffffffff];
const [HIDDEN_SLOTS, ORIGINAL_SLOT] = [/^records\/(git|history)\//, /^records\/handoffs\/([a-f0-9]{64})$/];
const HEAD_TEXTS = ['slot', 'title', 'summary', 'agent', 'updated_at'];
const RAW_FIELDS = ['slot_tag', 'created', 'updated', 'author', 'last_editor'];
const RECORD_IDS = { context: 'cid', secret: 'sid', handoff: 'hid' };
const isUnlisted = slot => HIDDEN_SLOTS.test(slot || '') || isChatSyncSlot(slot);
export const toArray = value => (Array.isArray(value) ? value : []);
export function toList(value, separator = ',') {
  if (Array.isArray(value)) return value.filter(Boolean);
  return `${value || ''}`.split(separator).flatMap(part => part.trim() || []);
}
export function receiptNumber(res, eventName, index = 0) {
  const n = Number(receiptValue(res, eventName).split(':').at(index) || 0);
  ensure(Number.isSafeInteger(n) && n > 0, `missing positive ${eventName} receipt value`, ProtocolError);
  return n;
}
export function pageWindow(page, limit, fallback) {
  const [p, size] = [Math.max(1, Number(page || 1)), Math.max(1, Number(limit || fallback))];
  return { page: p, limit: size, start: (p - 1) * size, end: p * size };
}
function linkChatHead(body, circle) {
  try {
    const head = JSON.parse(body);
    return head?.prev && !head.prev_circle ? JSON.stringify({ ...head, prev_circle: circle }) : body;
  } catch (err) {
    if (err instanceof SyntaxError) return body;
    throw err;
  }
}
export class ClientContexts extends ClientKeys {
  async _collect(type, { args, decode, locked, accept = () => true, keep = () => true, max = Infinity, strict }) {
    const [id, found] = [RECORD_IDS[type], { items: [], total: 0, epoch: 0, cursor: 0 }];
    const seen = new Set();
    const add = async raw => {
      if (!raw || seen.has(raw[id]) || !accept(raw)) return;
      seen.add(raw[id]);
      let item;
      try {
        item = await decode(raw);
      } catch (err) {
        if (strict) throw err;
        item = { [id]: raw[id], ...locked(raw), locked: true, error: errorMessage(err) };
      }
      if (keep(item)) found.items.push(item);
    };
    const read = async cursor => {
      const page = (await this._read(`get_${type}s`, args(cursor))) || {};
      for (const raw of toArray(page[`${type}s`])) await add(raw);
      return page;
    };
    const pages = await collectPages(read, (page, cursor) => {
      const next = Number(page.next_cursor || 0);
      const advanced = Number.isSafeInteger(next) && next >= 0 && (!cursor || next < cursor);
      ensure(advanced, `incomplete ${type} list: the page cursor did not advance`, ProtocolError);
      Object.assign(found, { total: Number(page.total || found.total), epoch: Number(page.epoch || found.epoch), cursor: next });
      return found.items.length < max ? next : 0;
    });
    for (let n = pages.at(-1).truncated && !found.cursor ? found.total : 0; n >= 1 && found.items.length < max; n--)
      if (!seen.has(n)) await add(await this._read(`get_${type}`, [type === 'handoff' ? n : String(n)]));
    return found;
  }
  async _readBody(data, epoch = null) {
    const blobIds = toArray(data.blob_ids);
    const keyMap = epoch === null ? this.keysByEpoch : new Map([...this.keysByEpoch].filter(([ep]) => ep <= epoch));
    if (blobIds.length) {
      const okBytes = data.bytes !== undefined && Number.isSafeInteger(Number(data.bytes)) && Number(data.bytes) >= 0;
      ensure(okBytes, 'context integrity error: missing byte length for blob-backed record', ProtocolError);
      ensure(
        /^[a-f0-9]{64}$/.test(String(data.sha256 || '')),
        'context integrity error: missing sha256 digest for blob-backed record',
        ProtocolError
      );
    }
    const parts = await mapLimit(blobIds, 8, async id => {
      const blob = await this._read('get_blob', [Number(id)]);
      ensure(blob?.payload, `missing encrypted blob #${id}`, ProtocolError);
      return decryptE2E3(blob.payload, keyMap, ep => recordAad(this.circleId, ep, 'blob')).plaintext;
    });
    const body = parts.length ? parts.join('') : data.body || '';
    const [bytes, sha256] = [Buffer.byteLength(body, 'utf8'), sha256Hex(body)];
    const badLen = `context integrity error: expected ${data.bytes} bytes, got ${bytes}`;
    const badSha = `context integrity error: sha256 mismatch (expected ${data.sha256}, got ${sha256})`;
    ensure(data.bytes === undefined || bytes === Number(data.bytes), badLen, ProtocolError);
    ensure(!data.sha256 || sha256 === data.sha256, badSha, ProtocolError);
    return { body, sha256 };
  }
  async _decryptContextRecord(raw, mode = 'full') {
    if (!raw) return null;
    const { data, epoch } = this._open('ctx', raw.payload, raw.slot_tag);
    const slot = data?.slot ? normalizeSlotName(data.slot) : '';
    const matches = slot && computeSlotTag(this.slotKey, slot) === raw.slot_tag;
    ensure(matches, 'context slot mismatch', ProtocolError);
    const head = { ...pick(raw, ['cid', 'rev']), ...texts(data, HEAD_TEXTS), slot, tags: toArray(data.tags) };
    Object.assign(head, { title: head.title || head.slot, archived: Boolean(raw.archived) });
    if (mode === 'headers' || (mode === 'list' && isUnlisted(slot)))
      return { ...head, bytes: Number(data.bytes || 0), sha256: data.sha256 || '' };
    if (mode === 'list-deferred')
      return { ...head, pinned: Boolean(raw.pinned), ...pick(raw, RAW_FIELDS), _rawData: data, _epoch: epoch };
    const content = { ...(await this._readBody(data, epoch)), blob_ids: toArray(data.blob_ids), key_epoch: epoch };
    return { ...head, ...content, pinned: Boolean(raw.pinned), ...pick(raw, RAW_FIELDS) };
  }
  _prepareContext({ slot, title = '', body = '', summary: summaryArg = '', tags = [], agent = '' }) {
    const name = normalizeSlotName(slot);
    const [slotTag, text] = [computeSlotTag(this.slotKey, name), String(body ?? '')];
    const summary = summaryArg || text.slice(0, 180).replace(/\s+/g, ' ').trim();
    const head = { slot: name, title: title || name, summary, tags: toList(tags), agent: agent || this.handle || 'cli' };
    const meta = { sha256: sha256Hex(text), bytes: Buffer.byteLength(text, 'utf8'), updated_at: new Date().toISOString() };
    const doc = { ...head, body: text, blob_ids: [], ...meta };
    const [epoch, key] = [this.keyEpoch, this._requireActiveKey()];
    const envelope =
      doc.bytes <= INLINE_CONTEXT_BODY_LIMIT
        ? encryptJsonE2E3(key, epoch, doc, recordAad(this.circleId, epoch, 'ctx', slotTag))
        : '';
    const inline = Boolean(envelope) && envelope.length <= (doc.bytes < 3 ? MAX_CONTEXT_PAYLOAD : MAX_INLINE_CONTEXT_CIPHERTEXT);
    const chunks = inline ? [] : splitUtf8ByByteBudget(text);
    const blobAad = recordAad(this.circleId, epoch, 'blob');
    const sealedChunks = chunks.map(chunk => {
      const sealed = encryptE2E3(key, epoch, chunk, blobAad);
      const err =
        doc.bytes < 3
          ? 'context record is too large. shorten its metadata'
          : `invalid context blob size (${sealed.length} bytes)`;
      ensure(sealed.length >= 48 && sealed.length <= 49152, err);
      return sealed;
    });
    return { doc, slotTag, envelope, inline, chunks, sealedChunks, epoch, key };
  }
  preflightContextWrite(opts) {
    const { doc, slotTag, envelope, inline, chunks, epoch, key } = this._prepareContext(opts);
    if (!inline) this._sealBlobIndex(doc, slotTag, Array(chunks.length).fill(MAX_BLOB_ID), epoch, key);
    const counts = { blob_writes: chunks.length, total_writes: chunks.length + 1 };
    return { inline, body_bytes: doc.bytes, envelope_chars: envelope.length, ...counts };
  }
  _sealBlobIndex(doc, slotTag, blobIds, epoch = this.keyEpoch, key = this._requireActiveKey()) {
    const aad = recordAad(this.circleId, epoch, 'ctx', slotTag);
    const payload = encryptJsonE2E3(key, epoch, { ...doc, body: '', blob_ids: blobIds }, aad);
    const usage = `${payload.length} of ${MAX_CONTEXT_PAYLOAD} bytes`;
    ensure(payload.length <= MAX_CONTEXT_PAYLOAD, `context record is too large (${usage}). shorten its metadata`);
    return payload;
  }
  async putContext(opts) {
    const { expectedRev = null, pin = false, archive = false, returnPending = false, submitOpts = null } = opts;
    const { onSubmitted = null, onBlobSubmitted = null, onBlobConfirmed = null, onReceipt = null, existingBlobIds = null } = opts;
    const { doc, slotTag, envelope, inline, chunks, sealedChunks, epoch, key } = this._prepareContext(opts);
    const send = (method, params, notify) =>
      this.signer.circleCall(this.circleId, method, params, 10000, false, notify, submitOpts);
    if (!inline) this._sealBlobIndex(doc, slotTag, Array(chunks.length).fill(MAX_BLOB_ID), epoch, key);
    const hasExp = expectedRev !== null && expectedRev !== undefined;
    const existing =
      !hasExp || (!inline && Number(expectedRev) >= 0) ? await this.getRawContext(doc.slot, { cidFallback: false }) : null;
    const rev = Number(expectedRev ?? existing?.rev ?? 0);
    if (hasExp && !inline && rev >= 0) {
      const curRev = Number(existing?.rev || 0);
      ensure(curRev === rev, `context revision mismatch (expected ${rev}, current ${curRev})`);
    }
    const seedBlobs =
      !inline &&
      Array.isArray(existingBlobIds) &&
      existingBlobIds.length <= sealedChunks.length &&
      existingBlobIds.every(id => Number.isSafeInteger(id) && id > 0)
        ? existingBlobIds
        : [];
    const [blobIds, journalErrors, callbackErrors] = [[...seedBlobs], [], []];
    const notifyReceipt = async (...args) => {
      try {
        await onReceipt?.(...args);
      } catch (err) {
        callbackErrors.push(errorMessage(err));
      }
    };
    for (let i = blobIds.length; i < sealedChunks.length; i++) {
      const stored = assertOk(await send('put_blob', [sealedChunks[i]], onBlobSubmitted || onSubmitted), 'put_blob');
      if (stored.journal_error) journalErrors.push({ tx_hash: stored.tx_hash, error: stored.journal_error });
      blobIds.push(receiptNumber(stored, 'BlobPut'));
      await onBlobConfirmed?.({ slot: doc.slot, sha256: doc.sha256, chunkCount: sealedChunks.length, blobIds: [...blobIds] });
      await notifyReceipt('chunk', blobIds.length, sealedChunks.length);
    }
    const payload = inline ? envelope : this._sealBlobIndex(doc, slotTag, blobIds, epoch, key);
    const res = await send('put_context', [slotTag, rev, (pin ? 1 : 0) | (archive ? 2 : 0), payload], onSubmitted);
    if (res?.journal_error) journalErrors.push({ tx_hash: res.tx_hash, error: res.journal_error });
    const warn = () => ({
      ...(journalErrors.length && { journal_error: journalErrors.at(-1).error, journal_errors: journalErrors }),
      ...(callbackErrors.length && { receipt_callback_errors: callbackErrors })
    });
    if (returnPending && res?.state === 'unknown' && res.tx_hash)
      return { ...res, ...(blobIds.length && { blob_ids: blobIds }), ...warn() };
    assertOk(res, 'put_context');
    await notifyReceipt('context');
    const saved = { cid: receiptNumber(res, 'ContextPut'), rev: rev >= 0 ? rev + 1 : null, slot: doc.slot, slot_tag: slotTag };
    return receipt(res, { ...saved, blob_ids: blobIds, ou: res.ou, ...warn() });
  }
  async getRawContext(slotOrCid, { cidFallback = true } = {}) {
    const ref = String(slotOrCid ?? '').trim();
    if (!ref) return null;
    const bySlot = typeof slotOrCid !== 'number';
    if (bySlot) {
      const tag = computeSlotTag(this.slotKey, ref);
      const raw = await this._view('get_context', [tag]);
      ensure(!raw || raw.slot_tag === tag, 'context slot mismatch', ProtocolError);
      if (raw || !cidFallback || !/^\d+$/.test(ref)) return raw || null;
    }
    const record = await this._view('get_context', [ref]);
    ensure(!record || Number(record.cid) === Number(ref), 'context id mismatch', ProtocolError);
    return record || null;
  }
  async getContext(slotOrCid, opts) {
    return this._decryptContextRecord(await this.getRawContext(slotOrCid, opts), opts?.mode || 'full');
  }
  _collectContexts({ includeArchived = false, strict = false, mode = 'full' } = {}) {
    const args = cursor => [1, 50, includeArchived ? 1 : 0, 0, cursor];
    const accept = raw => includeArchived || !raw.archived;
    const decode = raw => this._decryptContextRecord(raw, mode);
    return this._collect('context', { strict, args, accept, decode, locked: raw => ({ rev: raw.rev, slot_tag: raw.slot_tag }) });
  }
  async listContexts({ page = 1, limit = 25, includeArchived = false, strict = false, filter = null } = {}) {
    const { start, end, ...view } = pageWindow(page, limit, 25);
    const all = await this._collectContexts({ includeArchived, strict, mode: 'list-deferred' });
    const items = all.items.filter(c => !isUnlisted(c.slot) && (!filter || filter(c)));
    const pinned = c => Number(Boolean(c.pinned));
    items.sort((a, b) => pinned(b) - pinned(a) || Number(b.updated || 0) - Number(a.updated || 0));
    const total = filter ? items.length : all.total - (all.items.length - items.length);
    const contexts = await mapLimit(items.slice(start, end), 8, async item => {
      if (item.locked || !item._rawData) return item;
      const { _rawData: data, _epoch: epoch, ...head } = item;
      try {
        return { ...head, ...(await this._readBody(data, epoch)), blob_ids: toArray(data.blob_ids), key_epoch: epoch };
      } catch (err) {
        if (strict) throw err;
        return { cid: head.cid, rev: head.rev, slot_tag: head.slot_tag, locked: true, error: errorMessage(err) };
      }
    });
    return { total, ...view, truncated: end < items.length, contexts };
  }
  async clearChatContext({ agent = this.handle || 'owner', note = 'started fresh chat context', onSubmitted } = {}) {
    const rev = Number((await this.getRawContext(CHAT_SESSION_SLOT))?.rev || 0);
    const session = { session_epoch: rev + 1, cleared_at: new Date().toISOString() };
    const body = JSON.stringify({ ...session, cleared_by: agent, note }, null, 2);
    const marker = { slot: CHAT_SESSION_SLOT, title: 'Shared Chat Session Boundary', tags: ['chat', 'session'], body };
    const res = await this.putContext({ ...marker, expectedRev: rev, agent, onSubmitted, returnPending: true });
    return { ...res, ...session };
  }
  async _copyContexts(child, handoffs) {
    const records = (await this._collectContexts({ strict: true })).items.reverse();
    const [known, knownCids] = [new Set(records.map(c => c.slot)), new Set(records.map(c => Number(c.cid)))];
    const keepRecord = rec => {
      const digest = ORIGINAL_SLOT.exec(rec.slot)?.[1];
      if (digest) ensure(rec.sha256 === digest, 'missing original markdown for an active handoff', ProtocolError);
      if (known.has(rec.slot)) return;
      known.add(rec.slot);
      knownCids.add(Number(rec.cid));
      records.push(rec);
    };
    for (const slot of handoffs.flatMap(h => h.ctx_slots)) {
      if (!ORIGINAL_SLOT.test(slot) || known.has(slot)) continue;
      const original = await this.getContext(slot);
      ensure(original, 'missing original markdown for an active handoff', ProtocolError);
      keepRecord(original);
    }
    for (const h of handoffs) {
      const linkedCid = Number(h.ctx_cid || 0);
      if (!linkedCid || knownCids.has(linkedCid)) continue;
      const linked = await this.getContext(linkedCid);
      ensure(linked, `missing linked context #${linkedCid} for handoff #${h.hid}`, ProtocolError);
      keepRecord(linked);
    }
    const chat = records.find(c => c.slot === CHAT_SESSION_SLOT);
    const marker = chat || (await retryRead(() => this.getContext(CHAT_SESSION_SLOT)));
    const headSlot = `chat/sync/v1/${marker?.body ? sha256Hex(marker.body) : 'initial'}/head`;
    const head = known.has(headSlot) ? null : await retryRead(() => this.getContext(headSlot));
    if (head?.body) records.push({ ...head, body: linkChatHead(head.body, this.circleId) });
    const circleLine = new RegExp(`(- [Cc]ircle ID: )${this.circleId}`);
    const [cids, digests] = [new Map(), new Map()];
    for (const c of records) {
      const isPlaybook = c.slot === AGENTS_PLAYBOOK_SLOT;
      const body = isPlaybook ? c.body.replace(circleLine, `$1${child.circleId}`) : c.body;
      const copy = { ...c, body, pin: c.pinned, archive: c.archived, expectedRev: 0 };
      cids.set(c.cid, (await child.putContext(copy)).cid);
      digests.set(c.slot, sha256Hex(body));
    }
    const verify = () =>
      mapLimit([...digests], 8, async ([slot, sha256]) => {
        const mismatch = `child context parity mismatch for slot "${slot}" before sealing parent`;
        ensure((await child.getContext(slot))?.sha256 === sha256, mismatch, ProtocolError);
      });
    return { count: digests.size, cids, verify };
  }
}
