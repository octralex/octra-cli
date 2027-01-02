import { sha256Hex } from './crypto-kdf.js';
import { errorMessage, ProtocolError, ValidationError } from './errors.js';
import * as sync from './chat-sync-merge.js';
import { openChatStore, emptyChatStore, chatTransport } from './chat-sync-io.js';
import { loadChatSyncPolicy, clearChatSyncLocalFiles } from './session-state.js';
export * from './chat-sync-merge.js';
export { chatSyncPolicyPath, chatSyncStorePath, chatSyncLockPath, loadChatSyncPolicy } from './session-state.js';
export { saveChatSyncPolicy, clearChatSyncLocalFiles, markCliLocalClear } from './session-state.js';
export function createChatSyncEngine(options = {}) {
  const { client, stateDir, onUpdate, onNotify, labelFor, selfHandle = client?.handle || '', contextMessages = 0 } = options;
  const { quietMs = sync.DEFAULT_QUIET_MS, maxWaitMs = sync.DEFAULT_MAX_WAIT_MS } = options;
  const { activePollMs = sync.DEFAULT_ACTIVE_POLL_MS, idlePollMs = sync.DEFAULT_IDLE_POLL_MS } = options;
  const maxPollMs = options.maxPollMs ?? sync.DEFAULT_MAX_POLL_MS;
  const state = openChatStore(options);
  const { scopeId, store, policy, acquire, persist, savePolicy } = state;
  const jobs = {};
  let [quiet, deadline, poll, interval, lastActivity] = [null, null, null, activePollMs, Date.now()];
  const inactive = token => token !== state.change || state.stopped || policy.mode !== 'sync';
  const busy = () => Boolean(jobs.flush || jobs.pull);
  const emit = extra => onUpdate?.({ status: getStatus(), ...extra });
  const transport = chatTransport(client, state, { inactive, refresh, reset, applyHead, emit, pause, fillRecent, onNotify });
  function getHeaderBadge() {
    if (policy.mode !== 'sync') return 'this device';
    if (policy.paused || store.pending_reset || state.ioError || state.lockError) return 'paused';
    if (busy() || store.inflight) return 'syncing';
    if (store.queue.length) return 'queued · ' + store.queue.length;
    return !store.gen || state.error ? 'paused' : 'synced';
  }
  function getStatus() {
    const { mode, max_budget_ou, spent_ou, consented_at, device_id } = policy;
    const { gen, head_rev, inflight, pending_reset } = store;
    const [writer_locked, paused] = [Boolean(state.lockError), Boolean(policy.paused || state.lockError)];
    const pause_reason = state.lockError || policy.pause_reason || state.ioError || state.error || '';
    const health = { badge: getHeaderBadge(), paused, writer_locked, pause_reason, persistence_error: state.ioError };
    const counts = { queued: store.queue.length, committed: store.committed.length, inflight: inflight ? { ...inflight } : null };
    const pages = { has_older_pages: Boolean(pointer()), loaded_pages: store.loaded_pages.length };
    const budget = { remaining_budget_ou: Math.max(0, max_budget_ou - spent_ou), pending_reset, tx_count: state.txCount };
    const base = { mode, max_budget_ou, spent_ou, consented_at, device_id, gen, head_rev };
    return { ...base, ...health, ...counts, ...pages, ...budget, syncing: busy() };
  }
  const cleared = () => (store.local_clear?.gen === store.gen ? store.local_clear : null);
  const all = () => store.loaded_pages.flatMap(p => p.messages).concat(store.committed);
  let [clearedSrc, clearedSet] = [null, null];
  const visible = rows => {
    const ids = cleared()?.cleared_ids;
    if (!ids?.length) return rows;
    if (ids !== clearedSrc) [clearedSrc, clearedSet] = [ids, new Set(ids)];
    return rows.filter(m => !clearedSet.has(m.id));
  };
  const entries = (rows, remote = true) => rows.map(m => sync.feedEntryFromSyncMessage(m, { remote, labelFor, selfHandle }));
  const getVisibleCommittedMessages = () => visible(all());
  function getVisibleFeedEntries() {
    const rows = getVisibleCommittedMessages();
    return entries(rows).concat(entries(sync.mergeMessageLists(rows, store.queue).slice(rows.length), false));
  }
  function pointer() {
    const first = store.loaded_pages[0];
    const prev = first ? first.prev : store.prev_page;
    if (prev && prev !== cleared()?.stop_page) return { prev, circle: first?.prev_circle || store.prev_circle };
  }
  async function loadOlderPage() {
    const [token, ptr] = [state.change, pointer()];
    const fail = reason => ({ ok: false, reason, messages: [] });
    if (inactive(token) || store.pending_reset || !ptr) return fail('no older pages');
    if (store.loaded_pages.length >= sync.MAX_PAGE_DEPTH) return fail('max page depth reached');
    const { prev: slot, circle } = ptr;
    if (store.loaded_pages.some(p => p.slot === slot)) throw new ProtocolError('chat page cycle detected at ' + slot);
    const record = await transport.page(slot, circle);
    if (inactive(token) || store.pending_reset || pointer()?.prev !== slot) return fail('chat changed while paging');
    if (!record) return fail('older page not found');
    if (sync.chatPageSlot(record.body) !== slot) throw new ProtocolError('chat page digest mismatch for ' + slot);
    const doc = sync.validateChatDoc(record.body, store.gen);
    sync.mergeMessageLists(all(), doc.messages);
    const { prev, prev_circle, messages: rows } = doc;
    store.loaded_pages.unshift({ slot, prev, prev_circle: prev_circle || circle, messages: rows });
    persist();
    const messages = visible(doc.messages);
    emit({ prepended: entries(messages) });
    return { ok: true, slot, messages, hasMore: Boolean(doc.prev) };
  }
  async function fillRecent(token) {
    const target = Math.min(20, contextMessages);
    while (target && !inactive(token) && pointer() && getVisibleCommittedMessages().length < target)
      if (!(await loadOlderPage()).ok) break;
  }
  function applyHead({ doc, rev }) {
    if (inactive(state.change) || store.pending_reset || doc.gen !== store.gen || rev < store.head_rev) return [];
    const known = all().concat(store.queue);
    const arrived = visible(sync.mergeMessageLists(known, doc.messages).slice(known.length));
    const [nextPrev, nextCircle] = [doc.prev || null, doc.prev_circle || null];
    const ids = new Set(doc.messages.map(m => m.id));
    const nextQueue = store.queue.filter(m => !ids.has(m.id));
    const sameMeta = rev === store.head_rev && nextPrev === store.prev_page && nextCircle === store.prev_circle;
    const unchanged =
      sameMeta && !arrived.length && nextQueue.length === store.queue.length && doc.messages.length === store.committed.length;
    if (nextPrev !== store.prev_page) store.loaded_pages = [];
    const next = { committed: doc.messages, head_rev: rev, prev_page: nextPrev, prev_circle: nextCircle, queue: nextQueue };
    Object.assign(store, next);
    if (!unchanged) persist();
    if (arrived.length) emit({ arrived: entries(arrived) });
    return arrived;
  }
  const clearTimers = () => (clearTimeout(quiet), clearTimeout(deadline), (deadline = null));
  function scheduleFlush() {
    if (inactive(state.change) || policy.paused || state.lockError || store.pending_reset) return;
    if (!store.queue.length && !store.inflight) return;
    clearTimeout(quiet);
    const run = () => (clearTimers(), flush().catch(report));
    quiet = setTimeout(run, quietMs).unref();
    deadline ??= setTimeout(run, Math.max(quietMs, maxWaitMs)).unref();
  }
  function schedulePoll() {
    clearTimeout(poll);
    if (inactive(state.change)) return;
    const delay = Date.now() - lastActivity > 60000 ? Math.max(interval, idlePollMs) : interval;
    poll = setTimeout(() => pull().catch(report).finally(schedulePoll), delay).unref();
  }
  const noteActivity = () => ([lastActivity, interval] = [Date.now(), activePollMs]);
  function report(err) {
    state.error = errorMessage(err);
    if (/conflicting body for message id/i.test(state.error)) pause(state.error);
    else interval = Math.min(maxPollMs, Math.round(interval * 1.5));
    return { ok: false, error: state.error, arrived: [] };
  }
  async function run(op, other) {
    refresh();
    const writing = op === 'flush';
    if (inactive(state.change) || (writing && (policy.paused || !acquire())))
      return writing ? getStatus() : { ok: false, skipped: true, arrived: [] };
    if (jobs[op]) return jobs[op];
    jobs[op] = Promise.resolve(jobs[other])
      .then(() => (inactive(state.change) ? undefined : transport[op]()))
      .catch(report)
      .finally(() => {
        delete jobs[op];
        if (store.queue.length && !store.inflight) scheduleFlush();
        emit();
      })
      .then(result => (writing ? getStatus() : result));
    return jobs[op];
  }
  const [flush, pull] = [() => run('flush', 'pull'), () => run('pull', 'flush')];
  function captureMessage(spec) {
    refresh();
    noteActivity();
    const result = capture(spec);
    if (result.queued) scheduleFlush();
    return (emit(), result);
  }
  function reset(gen, pending_reset = false) {
    Object.assign(store, emptyChatStore(gen), { pending_reset, excluded_ids: store.excluded_ids });
    clearTimers();
    if (policy.mode === 'sync') persist();
  }
  function beginSharedReset() {
    const cancelled = (state.change++, store.queue.length);
    return (reset(store.gen, true), emit(), { cancelled });
  }
  async function completeSharedReset(body) {
    const gen = body ? sha256Hex(body) : await transport.generation();
    return (reset(gen), emit(), { gen });
  }
  function failSharedReset(reason) {
    store.pending_reset = false;
    if (reason) state.error = reason;
    if (policy.mode === 'sync') persist();
    emit();
  }
  const leave = () => (
    clearTimers(),
    clearTimeout(poll),
    state.release(),
    policy.mode === 'memory-only' && Object.assign(store, emptyChatStore())
  );
  function refresh() {
    if (inactive(state.change)) return;
    const disk = loadChatSyncPolicy(scopeId, stateDir);
    if (disk.device_id !== policy.device_id) {
      state.change++;
      Object.assign(policy, { paused: true, pause_reason: 'chat settings changed or unavailable. reopen this workspace' });
      return (clearTimers(), emit());
    }
    const modeChanged = disk.mode !== policy.mode;
    const sameLimits = disk.max_budget_ou === policy.max_budget_ou && disk.spent_ou <= policy.spent_ou;
    if (!modeChanged && disk.paused === policy.paused && sameLimits && !disk.cli_cleared_at) return;
    state.change++;
    Object.assign(policy, disk, { spent_ou: Math.max(disk.spent_ou, policy.spent_ou) });
    clearTimers();
    if (modeChanged) leave();
    const externalClear = state.owns && applyClear();
    scheduleFlush();
    emit({ externalMode: modeChanged ? policy.mode : null, externalClear });
  }
  function pause(reason) {
    state.change++;
    Object.assign(policy, { paused: true, pause_reason: String(reason || 'paused') });
    return (savePolicy(), clearTimers(), emit());
  }
  const unpause = () => Object.assign(policy, { paused: false, pause_reason: '' }) && (state.error = '');
  const start = () => !inactive(state.change) && (acquire(), pull().then(scheduleFlush).catch(report), schedulePoll());
  function parseCap(value) {
    const cap = Math.floor(Number(value));
    if (!Number.isFinite(cap) || cap < 1000) throw new ValidationError('enter a budget cap of at least 1000 OU (0.001 OCT)');
    return cap;
  }
  function setMode(mode, { maxBudgetOu = null, resetSpent = false } = {}) {
    if (!sync.CHAT_SYNC_MODES.includes(mode)) throw new ValidationError('unsupported chat sync mode: ' + mode);
    state.change++;
    policy.mode = mode;
    unpause();
    if (mode === 'sync') {
      policy.consented_at ||= new Date().toISOString();
      if (maxBudgetOu !== null) policy.max_budget_ou = parseCap(maxBudgetOu);
      if (resetSpent) policy.spent_ou = 0;
    }
    savePolicy();
    if (mode === 'sync') {
      start();
      persist();
    } else {
      leave();
      if (mode === 'memory-only') clearChatSyncLocalFiles(scopeId, stateDir);
    }
    return (emit(), getStatus());
  }
  function setBudgetCap(value, { resume = false } = {}) {
    policy.max_budget_ou = parseCap(value);
    state.change++;
    if (resume && policy.mode === 'sync') unpause();
    savePolicy();
    emit();
    if (resume) scheduleFlush();
    return getStatus();
  }
  function resume({ retryUnknown = false } = {}) {
    if (!inactive(state.change) && acquire()) {
      if (retryUnknown && store.inflight && (!store.inflight.tx_hash || store.inflight.uncertain)) {
        if (store.inflight.charged_ou && !store.inflight.charged)
          [policy.spent_ou, store.inflight.charged] = [policy.spent_ou + Number(store.inflight.charged_ou), true];
        store.inflight = null;
        persist();
      }
      unpause();
      savePolicy();
      pull().then(scheduleFlush).catch(report);
    }
    return (emit(), getStatus());
  }
  const stop = () => (
    Object.assign(state, { stopped: true, change: state.change + 1 }),
    clearTimers(),
    clearTimeout(poll),
    state.close()
  );
  function capture(spec) {
    const msg = sync.makeSyncMessage({ ...spec, gen: store.pending_reset ? null : store.gen, deviceId: policy.device_id });
    const check = sync.evaluateSyncEligibility(msg, { mode: policy.mode, excludedIds: new Set(store.excluded_ids) });
    const result = reason => ({ queued: !reason, id: msg.id, reason, msg });
    if (!check.eligible) {
      const local = msg.file_derived || msg.visibility === 'local-only';
      if (msg.role === 'user' && (local || sync.containsSensitiveMaterial(msg.text))) {
        store.excluded_ids = [...store.excluded_ids, msg.id].slice(-200);
        if (policy.mode === 'sync') persist();
      }
      return result(check.reason);
    }
    if (store.pending_reset) return result('cross-device reset pending confirmation');
    if (!acquire()) {
      onNotify?.('this turn stays here · ' + state.lockError, true);
      return result(state.lockError || 'chat stopped');
    }
    store.queue.push(msg);
    return result(persist() ? '' : state.ioError || 'local persistence failed');
  }
  function clearLocal({ stamp = new Date().toISOString(), silent = false } = {}) {
    state.change++;
    const tempLock = policy.mode === 'device' && Boolean(store.gen) && !state.owns;
    if (tempLock) acquire();
    const [cancelled, ids] = [store.queue.length, new Set(cleared()?.cleared_ids)];
    for (const m of all().concat(store.queue)) ids.add(m.id);
    store.queue = [];
    store.loaded_pages = [];
    clearTimers();
    const { gen, head_rev: cleared_rev, prev_page: stop_page } = store;
    if (gen) store.local_clear = { gen, cleared_rev, stop_page, cleared_ids: [...ids].slice(-1000), cleared_at: stamp };
    try {
      if (policy.mode === 'sync' || store.gen) persist();
    } finally {
      if (tempLock) state.release();
    }
    if (!silent) emit();
    return { cancelled, inflight_tx: store.inflight?.tx_hash || null };
  }
  function applyClear() {
    const stamp = policy.cli_cleared_at;
    if (!stamp || state.lockError) return false;
    const newer = Date.parse(stamp) > (Date.parse(store.local_clear?.cleared_at) || 0);
    if (newer) clearLocal({ stamp, silent: true });
    return ((policy.cli_cleared_at = null), savePolicy(), newer);
  }
  applyClear();
  const resetActions = { beginSharedReset, completeSharedReset, failSharedReset };
  const actions = { captureMessage, flush, pull, loadOlderPage, clearLocal, ...resetActions };
  const lifecycle = { scopeId, start, stop, setMode, setBudgetCap, pause, resume, noteActivity };
  return { ...lifecycle, ...actions, getStatus, getHeaderBadge, getVisibleFeedEntries, getVisibleCommittedMessages };
}
