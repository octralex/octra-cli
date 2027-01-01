import { isDeepStrictEqual } from 'node:util';
import { canonicalAgent } from './agent-names.js';
import { collectPages, parsePriorityName, parseStatusName, pick, PRIORITY_NAMES, receipt } from './client-base.js';
import { STATUS_NAMES, texts } from './client-base.js';
import { ClientContexts, pageWindow, receiptNumber, toArray, toList } from './client-contexts.js';
import { computeSlotTag, normalizeSlotName } from './crypto-e2e.js';
import { ensure } from './crypto-kdf.js';
import { CryptoError, errorMessage, ProtocolError } from './errors.js';
const [NOTES_PER_PAGE, RELEASE] = [50, 0];
const CLOSED = [STATUS_NAMES.indexOf('done'), STATUS_NAMES.indexOf('cancelled')];
const IMPORT_QUEUES = new Map();
const [RAW_FIELDS, TEXT_FIELDS, LINK_FIELDS] = [
  'hid ctx_cid notes lease_until created updated author claimer'.split(' '),
  'from_agent title summary body created_at'.split(' '),
  'ctxSlot ctx_slot ctxSlots ctx_slots'.split(' ')
];
const statusName = code => STATUS_NAMES[code] || String(code);
const readable = result => (result?.locked ? null : result || null);
function statusMatches(code, raw) {
  const expired = raw.status === 1 && Boolean(raw.lease_expired);
  if (code < 0) return true;
  if (code === 0) return raw.status === 0 || expired;
  return raw.status === code && !(code === 1 && expired);
}
function normHid(hid) {
  const id = typeof hid === 'number' ? hid : typeof hid === 'string' && /^\d+$/.test(hid.trim()) ? Number(hid.trim()) : NaN;
  ensure(Number.isSafeInteger(id) && id > 0, `invalid handoff id: ${hid}`);
  return id;
}
function sameNote(copy, note) {
  const sameFields = ['kind', 'body', 'agent'].every(field => copy[field] === note[field]);
  const [srcAuthor, srcCreated] = [note.source_author || note.author || '', note.source_created ?? note.created ?? null];
  const sameProv =
    (!srcAuthor || copy.source_author === srcAuthor) && (srcCreated === null || copy.source_created === srcCreated);
  return sameFields && sameProv && (!note.created_at || copy.created_at === note.created_at);
}
function sameHandoff(copy, source, expectedCtxCid = 0) {
  const sameState = ['status', 'claimer', 'lease_until'].every(field => copy?.[field] === source[field]);
  if (!sameState || Number(copy.ctx_cid || 0) !== Number(expectedCtxCid || 0)) return false;
  if (copy.timeline.length !== source.timeline.length || copy.result?.locked || source.result?.locked) return false;
  if (!isDeepStrictEqual(readable(copy.result), readable(source.result))) return false;
  return copy.timeline.every((note, i) => sameNote(note, source.timeline[i]));
}
export class ClientHandoffs extends ClientContexts {
  _decryptHandoffRecord(raw) {
    const { data, epoch } = this._open('handoff', raw.payload);
    ensure(!data.author || data.author === raw.author, 'handoff author mismatch', ProtocolError);
    const recipient = canonicalAgent(data.to_agent);
    const prio = PRIORITY_NAMES[raw.priority] || String(raw.priority);
    const meta = { status: statusName(raw.status), status_code: raw.status, priority: prio, priority_code: raw.priority };
    const refs = { refs: toArray(data.refs), ctx_slots: toArray(data.ctx_slots) };
    const lists = { to_agent: recipient || 'any', next_steps: toArray(data.next_steps), ...refs };
    const flags = { private: Boolean(data.private || recipient === 'local'), lease_expired: Boolean(raw.lease_expired) };
    const result = this._openOrLocked('handoff_result', raw.result, String(raw.hid));
    return { ...pick(raw, RAW_FIELDS), ...texts(data, TEXT_FIELDS), ...meta, ...lists, ...flags, result, key_epoch: epoch };
  }
  _sealHandoff({ fromAgent, toAgent, title, summary, body, nextSteps, refs, ctxSlots, isPrivate, createdAt, author }) {
    const [who, priv] = [author || this.signer?.address || '', isPrivate || toAgent === 'local'];
    const head = { ...(who && { author: who }), from_agent: fromAgent || this.handle || 'cli', to_agent: toAgent || 'any' };
    const text = { title: String(title || '').trim(), summary: String(summary || '').trim(), body: String(body || '') };
    const lists = { next_steps: toList(nextSteps, '\n'), refs: toList(refs), ctx_slots: toList(ctxSlots) };
    const tail = { ...(priv && { private: true }), created_at: createdAt || new Date().toISOString() };
    return this._seal('handoff', { ...head, ...text, ...lists, ...tail });
  }
  async _withHandoffQueue(run) {
    const key = this.circleId || 'default';
    let release;
    const [prev, gate] = [IMPORT_QUEUES.get(key) || Promise.resolve(), new Promise(r => (release = r))];
    IMPORT_QUEUES.set(key, gate);
    await prev;
    try {
      return await run();
    } finally {
      if (IMPORT_QUEUES.get(key) === gate) IMPORT_QUEUES.delete(key);
      release();
    }
  }
  async createHandoff(opts) {
    const { toAgent = 'any', title, ctxCid = 0, priority = 'normal' } = opts;
    ensure(String(title || '').trim(), 'handoff title required');
    const ctxSlots = [...new Set(LINK_FIELDS.flatMap(field => toList(opts[field])).map(slot => normalizeSlotName(slot)))];
    let cid = Number(ctxCid || 0);
    for (const slot of ctxSlots) {
      if (cid) break;
      const linked = await this._view('get_context', [computeSlotTag(this.slotKey, slot)]);
      cid = Number(linked?.cid || 0);
    }
    const code = parsePriorityName(priority);
    const payload = this._sealHandoff({ ...opts, toAgent: canonicalAgent(toAgent), ctxSlots, createdAt: '' });
    ensure(payload.length <= 16384, `handoff payload is too large (${payload.length} of 16384 bytes)`);
    return this._withHandoffQueue(async () => {
      const res = await this._write('create_handoff', [code, cid, payload]);
      return receipt(res, { hid: receiptNumber(res, 'HandoffCreated'), priority: PRIORITY_NAMES[code], ctx_cid: cid });
    });
  }
  async importHandoff(opts) {
    const { statusCode = 0, priorityCode = 1, ctxCid = 0, leaseUntil = 0, author, claimer, expectedHid = 0 } = opts;
    const expHid = expectedHid ? normHid(expectedHid) : 0;
    const numbers = [statusCode, priorityCode, ctxCid, leaseUntil].map(v => Number(v || 0));
    ensure(!opts.result?.locked, 'cannot import locked handoff result', CryptoError);
    const result = readable(opts.result);
    ensure(!result || expHid > 0, 'expectedHid required to import a handoff result');
    const [payload, sealed] = [this._sealHandoff(opts), result ? this._seal('handoff_result', result, String(expHid)) : ''];
    ensure(payload.length <= 16384, `handoff payload is too large (${payload.length} of 16384 bytes)`);
    ensure(sealed.length <= 16384, `handoff result is too large (${sealed.length} of 16384 bytes)`);
    const people = [author || this.signer.address, claimer || ''];
    return this._withHandoffQueue(async () => {
      if (expHid > 0) {
        const count = (await this._readMeta())?.handoff_count;
        const okCount = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
        ensure(okCount, 'missing handoff_count in metadata', ProtocolError);
        ensure(count + 1 === expHid, `imported handoff #${count + 1} does not match the expected #${expHid}`, ProtocolError);
      }
      const res = await this._write('import_handoff', [...numbers, ...people, payload, sealed]);
      const hid = receiptNumber(res, 'HandoffImported');
      ensure(!expHid || hid === expHid, `imported handoff #${hid} does not match the expected #${expHid}`, ProtocolError);
      return receipt(res, { hid });
    });
  }
  async _readNotes(hid, expected) {
    let pagesLeft = Math.max(10, expected + 2);
    const read = offset => this._read('get_handoff_notes', [hid, offset, NOTES_PER_PAGE]);
    const pages = await collectPages(read, (page, offset) => {
      const next = Number(page?.next_offset || 0);
      pagesLeft -= 1;
      return pagesLeft > 0 && toArray(page?.notes).length && next > offset ? next : 0;
    });
    return pages.flatMap(page => toArray(page?.notes));
  }
  _openNote(hid, { seq, created, author, payload }, strict) {
    const head = { seq, created, author };
    try {
      const { data, epoch } = this._open('handoff_note', payload, String(hid));
      return { ...data, ...head, key_epoch: epoch };
    } catch (err) {
      if (strict) throw err;
      return { ...head, locked: true, error: errorMessage(err) };
    }
  }
  async getHandoff(hid, includeNotes = true, strict = false) {
    const id = normHid(hid);
    const raw = await this._read('get_handoff', [id]);
    if (!raw) return null;
    ensure(Number(raw.hid) === id, `handoff id mismatch (expected #${id}, got #${raw.hid})`, ProtocolError);
    const handoff = this._decryptHandoffRecord(raw);
    if (!includeNotes) return handoff;
    const expected = Number(raw.notes || 0);
    if (expected === 0) return { ...handoff, timeline: [] };
    const notes = await this._readNotes(id, expected);
    const partial = `incomplete timeline read for handoff #${hid} (${notes.length} of ${raw.notes})`;
    ensure(!strict || notes.length >= expected, partial, ProtocolError);
    return { ...handoff, timeline: notes.map(note => this._openNote(id, note, strict)) };
  }
  async listHandoffs({ status = 'all', toAgent = '', page = 1, limit = 25, strict = false } = {}) {
    const code = parseStatusName(status);
    const { start, end, ...view } = pageWindow(page, limit, 25);
    const wanted = toAgent ? String(canonicalAgent(toAgent)).toLowerCase() : '';
    const { items, total, epoch, cursor } = await this._collect('handoff', {
      strict,
      max: end,
      args: from => [code, 1, 50, from],
      accept: raw => statusMatches(code, raw),
      decode: raw => this._decryptHandoffRecord(raw),
      locked: raw => ({ status: statusName(raw.status) }),
      keep: item => !wanted || (!item.locked && [wanted, 'any'].includes(item.to_agent.toLowerCase()))
    });
    const truncated = cursor > 0 || items.length > end;
    return { total, ...view, epoch, truncated, next_cursor: cursor, handoffs: items.slice(start, end) };
  }
  async claimHandoff(hid, { lease = 300, agent = '', note = '' } = {}) {
    const id = normHid(hid);
    this._requireActiveKey();
    const body = String(note || '').trim();
    const claim = { kind: 'claim', agent: agent || this.handle || 'cli', body, created_at: new Date().toISOString() };
    const sealed = body ? this._seal('handoff_note', claim, String(id)) : '';
    ensure(sealed.length <= 8192, `handoff note is too large (${sealed.length} of 8192 bytes)`);
    const res = await this._write('claim_handoff', [id, Number(lease), sealed]);
    return receipt(res, { hid: id, lease_until: receiptNumber(res, 'HandoffClaimed', -1) });
  }
  async addHandoffNote(hid, fields) {
    return this._writeHandoffNote(hid, fields);
  }
  _sealHandoffNote(id, { agent = '', body = '', refs = [] }, original = null, prefix = '') {
    ensure(String(body || '').trim(), `${prefix}note body required`);
    const srcAuthor = original?.source_author || original?.author || '';
    const srcCreated = original?.source_created ?? original?.created ?? null;
    const [refList, isClaim] = [toList(refs), original?.kind === 'claim'];
    const prov = { ...(srcAuthor && { source_author: srcAuthor }), ...(srcCreated !== null && { source_created: srcCreated }) };
    const head = { agent: agent || this.handle || 'cli', body: String(body), ...(isClaim && { kind: 'claim' }) };
    const note = {
      ...head,
      ...(!isClaim || refList.length ? { refs: refList } : {}),
      ...prov,
      created_at: original?.created_at || new Date().toISOString()
    };
    const sealed = this._seal('handoff_note', note, String(id));
    ensure(sealed.length <= 8192, `${prefix}handoff note is too large (${sealed.length} of 8192 bytes)`);
    return sealed;
  }
  async _writeHandoffNote(hid, fields, original = null) {
    const id = normHid(hid);
    const res = await this._write('add_handoff_note', [id, this._sealHandoffNote(id, fields, original)]);
    return receipt(res, { hid: id, seq: receiptNumber(res, 'HandoffNote', -1) });
  }
  async updateHandoffStatus(hid, status, { agent = '', summary = '', body = '', refs = [] } = {}) {
    const [id, code] = [normHid(hid), status === 'release' ? RELEASE : parseStatusName(status)];
    ensure(code === RELEASE || CLOSED.includes(code), 'status must be release (0), done (2), or cancelled (3)');
    const result = { agent: agent || this.handle || 'cli', summary: String(summary || ''), body: String(body || '') };
    Object.assign(result, { refs: toList(refs), completed_at: new Date().toISOString() });
    const hasResult = result.summary || result.body || result.refs.length;
    const sealed = hasResult ? this._seal('handoff_result', result, String(id)) : '';
    ensure(sealed.length <= 16384, `handoff result is too large (${sealed.length} of 16384 bytes)`);
    const res = await this._write('complete_handoff', [id, code, sealed]);
    return receipt(res, { hid: id, status: STATUS_NAMES[code] });
  }
  async _activeHandoffs() {
    const { handoffs, truncated } = await this.listHandoffs({ limit: 100000, strict: true });
    ensure(!truncated, 'incomplete handoff list. cannot copy all active work.', ProtocolError);
    return handoffs.filter(h => h.status_code === 0 || h.status_code === 1).reverse();
  }
  async _copyHandoffs(child, handoffs, cids) {
    const copies = [];
    for (const { hid } of handoffs) {
      const s = await this.getHandoff(hid, true, true);
      ensure(s, `missing handoff #${hid} during rollover`, ProtocolError);
      const mappedCid = s.ctx_cid ? cids.get(s.ctx_cid) : 0;
      ensure(!s.ctx_cid || mappedCid > 0, `missing remapped context for handoff #${hid}`, ProtocolError);
      const state = { statusCode: s.status_code, priorityCode: s.priority_code, ctxCid: mappedCid, leaseUntil: s.lease_until };
      const meta = { fromAgent: s.from_agent, toAgent: s.to_agent, nextSteps: s.next_steps, ctxSlots: s.ctx_slots };
      const tail = { isPrivate: s.private, createdAt: s.created_at, expectedHid: copies.length + 1 };
      const copy = await child.importHandoff({ ...s, ...state, ...meta, ...tail });
      for (const note of s.timeline) await child._writeHandoffNote(copy.hid, note, note);
      copies.push({ hid: copy.hid, source: s, expectedCtxCid: mappedCid });
    }
    const verify = async () => {
      for (const { hid, source, expectedCtxCid } of copies) {
        const copy = await child.getHandoff(hid, true, true);
        const mismatch = `child handoff parity mismatch for hid #${hid} before sealing parent`;
        ensure(sameHandoff(copy, source, expectedCtxCid), mismatch, ProtocolError);
      }
    };
    return { count: copies.length, verify };
  }
}
