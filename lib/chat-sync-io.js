import * as files from './fs-safe.js';
import { chatSyncStorePath, chatSyncLockPath, loadChatSyncPolicy, saveChatSyncPolicy, claimChatLock } from './session-state.js';
import crypto from 'node:crypto';
import { CHAT_SESSION_SLOT } from './agent-names.js';
import { errorMessage, IoError, ProtocolError, SessionError, ValidationError } from './errors.js';
import { isTxNotFoundReply } from './rpc-core.js';
import * as sync from './chat-sync-merge.js';
export function emptyChatStore(gen = null) {
  const pages = { gen, head_rev: 0, prev_page: null, prev_circle: null, loaded_pages: [], committed: [] };
  const queue = { queue: [], inflight: null, local_clear: null, pending_reset: false, excluded_ids: [] };
  return { schema: sync.CHAT_SYNC_SCHEMA, ...pages, ...queue };
}
export function openChatStore({ client, network, stateDir, onNotify }) {
  const scope = { network: network || client?.network || 'devnet', circleId: client?.circleId, owner: client?.signer?.address };
  const scopeId = sync.chatSyncScopeId(scope);
  const [file, lock] = [chatSyncStorePath(scopeId, stateDir), chatSyncLockPath(scopeId, stateDir)];
  const instance_id = 'inst_' + crypto.randomBytes(6).toString('hex');
  const key = client?.slotKey ? sync.deriveLocalCacheKey(client.slotKey, scope) : null;
  const [policy, store] = [loadChatSyncPolicy(scope, stateDir), emptyChatStore()];
  const flags = { owns: false, change: 0, txCount: 0, stopped: false, lockError: '', ioError: '', error: '' };
  const state = { scopeId, policy, store, ...flags };
  const owns = () => {
    const r = files.readJsonFileIfExists(lock);
    return r.ok && r.data?.instance_id === instance_id;
  };
  let unreadable = false;
  function release() {
    state.lockError = '';
    try {
      if (state.owns && owns()) files.removeIfExists(lock);
    } finally {
      state.owns = false;
    }
  }
  function failCache(err) {
    unreadable = policy.paused = true;
    policy.pause_reason = state.ioError = 'encrypted chat cache unreadable: ' + errorMessage(err);
  }
  function readDisk() {
    const result = files.readTextFileIfExists(file);
    if (!result.ok) throw result.error;
    if (!result.exists) return null;
    const data = sync.decryptLocalState(key, scopeId, result.text);
    if (data?.schema !== sync.CHAT_SYNC_SCHEMA) throw new ValidationError('invalid chat cache');
    return data;
  }
  function load() {
    if (!key || policy.mode === 'memory-only') return;
    try {
      const data = readDisk();
      if (!data) return;
      Object.assign(store, emptyChatStore(), data);
      for (const k of ['committed', 'queue', 'loaded_pages', 'excluded_ids']) if (!Array.isArray(store[k])) store[k] = [];
      store.excluded_ids = store.excluded_ids.slice(-200);
    } catch (err) {
      failCache(err);
    }
  }
  function acquire({ reload = true } = {}) {
    if (state.stopped || unreadable || policy.mode === 'memory-only') return false;
    if (state.owns && owns()) return true;
    try {
      state.lockError = claimChatLock(lock, instance_id);
    } catch (err) {
      state.lockError = 'unable to open the local chat queue: ' + errorMessage(err);
    }
    state.owns = !state.lockError;
    if (state.owns && reload) load();
    return state.owns && !unreadable;
  }
  const savePolicy = () => save(true);
  function persist() {
    if (policy.mode === 'memory-only') return true;
    if (!key || state.lockError || state.stopped || unreadable) return false;
    if (state.owns && !owns()) {
      state.owns = false;
      state.lockError = 'chat sync lock ownership was transferred to another octra session';
      return false;
    }
    if (!state.owns) {
      if (!acquire({ reload: false })) return false;
      try {
        const disk = readDisk();
        if (disk && (!store.gen || !disk.gen || disk.gen === store.gen)) {
          store.gen ||= disk.gen || null;
          store.head_rev = Math.max(Number(store.head_rev || 0), Number(disk.head_rev || 0));
          for (const k of ['prev_page', 'prev_circle', 'inflight', 'local_clear']) store[k] ||= disk[k] || null;
          const arr = k => (Array.isArray(disk[k]) ? disk[k] : []);
          store.committed = sync.mergeMessageLists(arr('committed'), store.committed);
          store.queue = sync.mergeMessageLists(arr('queue'), store.queue);
          const pages = [...arr('loaded_pages'), ...store.loaded_pages].filter(p => p?.slot).map(p => [p.slot, p]);
          store.loaded_pages = [...new Map(pages).values()];
          store.excluded_ids = [...new Set([...arr('excluded_ids'), ...store.excluded_ids])].slice(-200);
        }
      } catch (err) {
        return (failCache(err), false);
      }
    }
    return save(false);
  }
  function save(settings) {
    try {
      if (settings) Object.assign(policy, saveChatSyncPolicy(scope, policy, stateDir));
      else {
        files.writeAtomic(file, sync.encryptLocalState(key, scopeId, store));
        state.ioError = '';
      }
      return true;
    } catch (err) {
      const target = settings ? 'chat sync policy' : 'encrypted chat queue';
      state.ioError = policy.pause_reason = 'failed to save ' + target + ': ' + errorMessage(err);
      policy.paused = true;
      if (!settings) savePolicy();
      onNotify?.(state.ioError, true);
      return false;
    }
  }
  function close() {
    state.stopped = true;
    process.off('exit', release);
    key?.fill(0);
    release();
  }
  process.once('exit', release);
  if (policy.mode !== 'sync' || (!acquire() && !unreadable)) load();
  return Object.assign(state, { acquire, release, persist, savePolicy, close });
}
export function chatTransport(client, state, hooks) {
  const { store, policy, persist, savePolicy } = state;
  const { inactive, refresh, reset, applyHead, emit, pause, fillRecent, onNotify } = hooks;
  function transition(gen) {
    if (gen === store.gen) return false;
    if (store.gen) {
      state.change++;
      const droppedQueued = store.queue.length;
      reset(gen);
      emit({ resetApplied: true, droppedQueued, gen });
      return true;
    }
    store.gen = gen;
    const unknown = gen === 'initial' ? [] : store.queue.filter(q => !q.gen);
    if (unknown.length) {
      store.excluded_ids = store.excluded_ids.concat(unknown.map(m => m.id)).slice(-200);
      store.queue = store.queue.filter(q => q.gen);
      onNotify?.('kept ' + unknown.length + ' turns on this device · no verified session when sent', true);
    }
    for (const q of store.queue) q.gen ||= gen;
    persist();
    return false;
  }
  const blocked = t => inactive(t) || policy.paused || store.pending_reset || state.lockError;
  async function generation() {
    const gen = sync.deriveChatGeneration(await client.getContext(CHAT_SESSION_SLOT));
    if (!gen) throw new ProtocolError('chat session boundary unavailable');
    return gen;
  }
  async function head(gen) {
    const record = await client.getContext(sync.chatHeadSlot(gen));
    if (record?.locked) throw new ProtocolError('chat sync head is locked (missing key epoch)');
    return { rev: Number(record?.rev || 0), doc: record ? sync.validateChatDoc(record.body, gen) : { gen, messages: [] } };
  }
  async function page(slot, preferred) {
    if (!sync.isValidChatPageSlot(slot)) throw new ValidationError('invalid page pointer: ' + slot);
    const direct = await client.getContext(slot);
    if (direct && !direct.locked) return direct;
    const history = new Map();
    for await (const part of client.workspaceHistory?.() || [])
      if (part.circle !== client.circleId) history.set(part.circle, part);
    for (const circle of new Set([preferred, ...history.keys()])) {
      const found = await history.get(circle)?.getContext(slot);
      if (found && !found.locked) return found;
    }
  }
  function settle(pending, spent = 0) {
    if (store.inflight !== pending) return;
    if (spent && !pending.charged) {
      policy.spent_ou += Number(spent);
      pending.charged = true;
      if (!savePolicy()) return;
    }
    store.inflight = null;
    persist();
  }
  async function reconcile(gen) {
    const p = store.inflight;
    if (!p || !state.owns) return true;
    if (p.gen && p.gen !== gen) return (settle(p), true);
    const remote = await head(gen);
    const ids = new Set(remote.doc.messages.map(m => m.id));
    const committed = p.msg_ids.length && p.msg_ids.every(id => ids.has(id));
    const hash = p.tx_hash || (!p.head_submitting && p.page_tx_hash);
    let success = committed;
    if (!success && hash && client.rpc?.call) {
      const rec = await client.rpc.call('contract_receipt', [hash], 2);
      success = rec?.result?.success;
      if (typeof success !== 'boolean') {
        const tx = await client.rpc.call('octra_transaction', [hash], 2);
        const dropped = ['rejected', 'failed', 'dropped'].includes(tx?.result?.status);
        const recMissing = Boolean(rec) && !rec.result && (!rec.error || isTxNotFoundReply(rec));
        if (!dropped && !(isTxNotFoundReply(tx) && recMissing)) return false;
      }
    } else if (!success && (p.head_submitting || p.tx_hash))
      return (pause('previous sync submit outcome unknown, verify receipts before retrying'), false);
    if (success === true && (committed || p.tx_hash)) {
      const verified = committed ? remote : await head(gen);
      if (store.inflight !== p) return false;
      applyHead(verified);
      store.queue = store.queue.filter(m => !p.msg_ids.includes(m.id));
    }
    settle(p, success === true ? p.charged_ou || p.reserved_ou : p.page_confirmed_ou || 0);
    return true;
  }
  async function pull() {
    const [skipped, token] = [{ ok: false, skipped: true, arrived: [] }, state.change];
    const gen = await generation();
    if (inactive(token) || (store.pending_reset && (!store.gen || gen === store.gen))) return skipped;
    const [resetApplied, active] = [transition(gen), state.change];
    await reconcile(gen);
    const remote = await head(gen);
    if (inactive(active) || store.pending_reset) return skipped;
    if (remote.rev !== store.head_rev) {
      const latest = await generation();
      if (inactive(active) || store.pending_reset) return skipped;
      if (latest !== gen) return (transition(latest), { ok: true, gen: latest, arrived: [], resetApplied: true });
    }
    const arrived = applyHead(remote);
    await fillRecent(active);
    state.error = '';
    return { ok: true, gen, rev: remote.rev, arrived, resetApplied };
  }
  function context(slot, body, isPage = false) {
    const [title, summary] = ['encrypted chat sync ' + (isPage ? 'page' : 'head'), isPage ? 'sealed page' : 'chat'];
    return { slot, body, title, summary, tags: ['local-only', 'chat-sync'], archive: true };
  }
  function preflight(doc) {
    const body_bytes = Buffer.byteLength(doc.body),
      inline = body_bytes <= 12000;
    const total_writes = inline ? 1 : 1 + Math.ceil(body_bytes / 32768);
    return client.preflightContextWrite?.(doc) ?? { inline, body_bytes, total_writes };
  }
  async function quote(writes) {
    const checks = writes.map(preflight);
    const payloadBytes = Math.max(256, ...checks.map(c => c.body_bytes));
    const opts = { method: 'put_context', payloadBytes };
    const unit = Number((await client.rpc?.resolveFee?.('circle_call', 10000, opts)) ?? 10000);
    const cost = unit * checks.reduce((n, c) => n + c.total_writes, 0);
    if (!Number.isSafeInteger(cost) || cost < 1) throw new ProtocolError('fee quote unavailable');
    if (policy.spent_ou + cost > policy.max_budget_ou)
      return pause(`chat sync cap reached (${policy.spent_ou}/${policy.max_budget_ou} OU)`);
    const meta = await client.rpc?.viewJson?.(client.circleId, 'get_meta', [], client.signer);
    if (meta?.archived || meta?.read_only) return pause('circle is read-only or archived');
    if (client.signer?.balance) {
      const bal = await client.signer.balance();
      const raw = Number(bal?.balance_raw ?? Math.round(Number(bal?.balance || 0) * 1e6));
      if (!Number.isFinite(raw) || raw < cost + sync.MIN_WALLET_RESERVE_OU) return pause('low OCT balance for chat sync');
    }
    return cost;
  }
  async function plan({ doc, rev }) {
    const { gen, prev, prev_circle, messages } = doc;
    const batch = store.queue.slice(0, sync.MAX_INLINE_BATCH_MESSAGES);
    while (batch.length && Buffer.byteLength(JSON.stringify(batch)) > sync.MAX_DOC_BYTES - 1024) batch.pop();
    if (!batch.length) return pause('one chat turn exceeds the sync page size');
    const combined = sync.mergeMessageLists(messages, batch.map(sync.wireMessage));
    const fresh = combined.slice(messages.length);
    if (!fresh.length) return (applyHead({ doc, rev }), null);
    const body = (rows, link = prev, circle = prev_circle) => {
      const links = { prev: link || undefined, prev_circle: circle || undefined };
      return JSON.stringify({ v: 1, gen, ...links, messages: rows.map(sync.wireMessage) });
    };
    const next = context(sync.chatHeadSlot(gen), body(combined));
    const writes = [next];
    if (messages.length && (!preflight(next).inline || combined.length > sync.MAX_INLINE_BATCH_MESSAGES)) {
      const [sealed, slot] = [body(messages), sync.chatPageSlot(body(messages))];
      if ((await client.getContext(slot))?.body !== sealed) writes.unshift(context(slot, sealed, true));
      next.body = body(fresh, slot, null);
    }
    const reserved_ou = await quote(writes);
    if (!reserved_ou) return;
    const [batch_id, page_slot] = ['bat_' + crypto.randomBytes(6).toString('hex'), writes.length > 1 ? writes[0].slot : null];
    const journal = { batch_id, page_slot, reserved_ou, charged_ou: 0, tx_hash: null, submitted_at: null };
    const pending = { ...journal, gen, expected_rev: rev, msg_ids: fresh.map(m => m.id) };
    return { pending, writes };
  }
  async function submit({ pending: p, writes }, token) {
    store.inflight = p;
    if (!persist()) return;
    emit();
    function beforeSubmit({ ou }) {
      refresh();
      if (blocked(token) || store.inflight !== p) throw new SessionError('sync cancelled before submit');
      const cost = Number(ou);
      if (!Number.isSafeInteger(cost) || cost <= 0 || policy.spent_ou + p.charged_ou + cost > policy.max_budget_ou)
        throw new ValidationError('chat sync cap reached at submit');
    }
    const record =
      (field, isPage = false) =>
      evt => {
        state.txCount++;
        if (store.inflight !== p) throw new SessionError('journal changed during submit');
        if (field === 'blob') (p.blob_tx_hashes ??= []).push(evt.tx_hash);
        else p[field] = evt.tx_hash;
        if (evt.uncertain) p.uncertain = true;
        if (field === 'tx_hash') p.submitted_at = new Date().toISOString();
        const ou = Number(evt.ou || 10000);
        if (isPage) p.page_charged_ou = (p.page_charged_ou || 0) + ou;
        p.charged_ou += ou;
        if (!persist()) throw new IoError('journal write failed');
      };
    for (const doc of writes) {
      if (blocked(token) || store.inflight !== p) throw new SessionError('sync cancelled before submit');
      const isPage = doc.slot === p.page_slot;
      if (!isPage) {
        p.head_submitting = true;
        if (!persist()) return;
      }
      const submitOpts = { priority: 'low', strictJournal: true, beforeSubmit };
      const hooks = {
        submitOpts,
        onBlobSubmitted: record('blob', isPage),
        onSubmitted: record(isPage ? 'page_tx_hash' : 'tx_hash', isPage)
      };
      const result = await client.putContext({ ...doc, ...hooks, expectedRev: isPage ? 0 : p.expected_rev, returnPending: true });
      if (result?.journal_error) return pause('journal write failed after submit: ' + result.journal_error);
      if (result?.state === 'unknown' || result?.stage === 'journal') return;
      if (!result?.ok) throw new ProtocolError(result?.receipt_error || result?.error?.message || 'chat sync write failed');
      if (isPage) {
        if ((await client.getContext(doc.slot))?.body !== doc.body)
          throw new ProtocolError('sealed page verification failed after write');
        p.page_confirmed_ou = p.page_charged_ou || Number(result.ou || 10000);
        persist();
        continue;
      }
      const verified = await head(p.gen);
      const ids = new Set(verified.doc.messages.map(m => m.id));
      if (!p.msg_ids.every(id => ids.has(id))) throw new ProtocolError('chat sync readback missing committed message IDs');
      refresh();
      settle(p, p.charged_ou || result.ou || p.reserved_ou);
      if (inactive(token)) return;
      applyHead(verified);
      await fillRecent(token);
      state.error = '';
    }
  }
  async function flush() {
    const token = state.change;
    if (blocked(token) || (!store.queue.length && !store.inflight)) return;
    const gen = await generation();
    if (blocked(token) || transition(gen) || !(await reconcile(gen))) return;
    store.queue = store.queue.filter(q => !q.gen || q.gen === gen);
    for (let i = 0; i <= sync.MAX_CONFLICT_RETRIES; i++) {
      if (blocked(token) || !store.queue.length) return;
      const latest = await generation();
      if (blocked(token)) return;
      if (latest !== gen) return transition(latest);
      const remote = await head(gen);
      if (blocked(token)) return;
      const batch = await plan(remote);
      if (!batch || blocked(token)) return;
      const confirmed = await generation();
      refresh();
      if (blocked(token)) return;
      if (confirmed !== gen) return transition(confirmed);
      const p = batch.pending;
      try {
        return await submit(batch, token);
      } catch (err) {
        const msg = errorMessage(err);
        if (/sync cancelled before submit|cap reached at submit/.test(msg)) {
          p.head_submitting = false;
          if (!p.page_tx_hash) settle(p, p.charged_ou);
          else persist();
          return msg.includes('cap reached') && pause(msg);
        }
        if (/WASM 145|\bconflict\b|context revision mismatch/i.test(msg) && i < sync.MAX_CONFLICT_RETRIES) {
          settle(p, p.charged_ou);
          continue;
        }
        if (!p.head_submitting && !p.tx_hash && !/journal/i.test(msg)) settle(p, p.charged_ou);
        return pause('sync paused: ' + msg);
      }
    }
  }
  return { generation, page, pull, flush };
}
