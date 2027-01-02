import { matchesWorkspace, isPresent, livePrivacy } from './ui-helpers.js';
import { AuthError, errorMessage } from './errors.js';
import { inspectAllAgentsAsync } from './agents.js';
import { CHAT_SESSION_SLOT, isChatSyncSlot } from './agent-names.js';
import { deriveChatGeneration } from './chat-sync.js';
import { inspectCustomAgent, loadCustomAgents } from './custom-agents.js';
import { loadAgentModels } from './models.js';
import { checkLocalRunnerStatus, parseRoutinesDoc, ROUTINES_SLOT } from './routines.js';
import { loadHandoffReviews, ownerSessionToken, saveChatHistory, sessionCall } from './session.js';
import { field } from './terminal.js';
import { summarizeResumeWork } from './resume.js';
import { current, itemId, preferCircleOnlyAgent, indexOfItem } from './workspace.js';
import {
  claimBalanceReq,
  commitWalletBalance,
  getWalletCache,
  invalidateWalletCaches,
  resetChatState,
  setWalletCache
} from './workspace-state.js';
import { fetchOctPrice } from './octra-price.js';
export function createData(app, ui) {
  const { client, draw, notify } = ui;
  let refreshing, polling;
  let bgGen = 0;
  let bgTask = Promise.resolve();
  const bgErrors = new Map();
  const requests = new Set();
  const report = err => notify(errorMessage(err), true);
  const scopeKey = () =>
    `${app.workspaceId || client?.workspaceId || client?.circleId || ''}:${app.network || client?.network || ''}:${client?.network || ''}:${client?.rpcUrl || ''}`;
  function applyChatReset(record) {
    if (!record?.body) return;
    let reset;
    try {
      reset = JSON.parse(record.body);
    } catch (err) {
      return notify('invalid chat reset. ' + errorMessage(err), true);
    }
    const cutoff = Date.parse(reset?.cleared_at);
    if (!Number.isFinite(cutoff)) return;
    const [nextGen, prior] = [deriveChatGeneration(record), app.chatSession];
    const synced = app.chatSync?.getStatus?.()?.mode === 'sync';
    const older = prior && (reset.session_epoch <= prior.session_epoch || cutoff < Date.parse(prior.cleared_at));
    if (synced ? prior && prior.gen === nextGen : older) return;
    app.chatSession = { ...reset, gen: nextGen };
    if (synced) return app.chatSync.pull().catch(report);
    const kept = app.feed.filter(item => (item.gen && nextGen ? item.gen === nextGen : Date.parse(item.ts) > cutoff));
    if (kept.length === app.feed.length && !prior) return;
    if (app.historyPos >= 0) app.input = field(app.draft || '');
    resetChatState(app, kept);
    const wsId = client?.workspaceId || client?.circleId || '';
    if (wsId && !app.ephemeralChat) saveChatHistory(wsId, kept);
    notify('circle chat reset applied. earlier messages are out of context.');
  }
  function update(tab, records, rank) {
    const id = itemId(tab, current(app, tab));
    app[tab] = rank ? records.sort((a, b) => rank(b) - rank(a)) : records;
    const index = isPresent(id) ? indexOfItem(app, tab, id) : -1;
    app.cursor[tab] = Math.max(0, index);
    if (index < 0 && tab === app.tab) app.scroll = 0;
  }
  const queueSig = () => {
    const ttl = Math.ceil((app.session?.ttl_remaining_sec || 0) / 60);
    const items = app.approvals.map(p => `${p.id}:${p.status}`).join(',');
    return `${app.session?.session_id || ''}:${ttl}:${app.errors.approvals || ''}:${items}`;
  };
  async function syncQueue() {
    const prevKey = queueSig();
    try {
      const read = (op, opts) => sessionCall(op, { ...opts, passive: true }, undefined, 3000);
      const sess = await read('ping');
      if (!matchesWorkspace(sess, client))
        throw new AuthError('another workspace is active. lock it before starting this agent session.');
      let owner_token = '';
      if (client?.signer?.privB64 && sess?.session_id) {
        try {
          owner_token = ownerSessionToken(client, sess);
        } catch (err) {
          if (!(err instanceof AuthError)) throw err;
        }
      }
      owner_token ||= ui.ownerToken || process.env.OCTRA_OWNER_TOKEN || '';
      const propArgs = { status: 'all', session_id: sess.session_id, ...(owner_token && { owner_token }) };
      const ps = (await read('wallet_proposals', propArgs)).proposals || [];
      const added = app.session && ps.find(p => p.status === 'pending' && !app.approvals.some(old => old.id === p.id));
      app.session = sess;
      delete app.errors.approvals;
      update('approvals', ps, p => Number(p.status === 'pending'));
      if (added) notify('request #' + added.id + ' is ready in approvals');
    } catch (err) {
      app.session = null;
      update('approvals', []);
      const msg = errorMessage(err);
      const report = err.code === 'ERR_PROTOCOL' || /another workspace/i.test(msg);
      app.errors.approvals = report ? msg : 'agent session unavailable. run octra unlock to resume approvals.';
    }
    if (queueSig() !== prevKey) draw();
  }
  const backupArchived = () => app.workspaceMode === 'local' && (app.backupJob?.status === 'complete' || app.backupNeedsCutover);
  const poll = async () => (app.demo || backupArchived() ? undefined : (polling ??= syncQueue().finally(() => (polling = null))));
  async function fetchHandoffDetail(h) {
    if (!h || h.locked || requests.has(h.hid) || app.details.has(h.hid) || (!h.notes && h.status !== 'done')) return;
    requests.add(h.hid);
    try {
      const full = await client.getHandoff(h.hid, true);
      if (full && app.handoffs.includes(h)) app.details.set(h.hid, full);
    } catch (err) {
      notify('handoff notes unavailable. ' + errorMessage(err), true);
    } finally {
      requests.delete(h.hid);
      draw();
    }
  }
  function loadDetail() {
    if (app.demo || backupArchived()) return;
    if (app.tab === 'handoffs') return fetchHandoffDetail(current(app));
    if (app.tab === 'home') return fetchHandoffDetail(summarizeResumeWork(app).primaryJob?.raw);
    if (app.tab !== 'wallets' || typeof client?.getWalletHistory !== 'function' || client?.workspaceMode === 'local') return;
    const w = current(app);
    if (!w || w.locked || !w.address || getWalletCache(app, app.txHistory, w)) return;
    const pending = { loading: true, transactions: [] };
    setWalletCache(app, app.txHistory, w, pending);
    draw();
    const save = r => getWalletCache(app, app.txHistory, w) === pending && (setWalletCache(app, app.txHistory, w, r), draw());
    client.getWalletHistory(w.name, { limit: 8 }).then(save, err => save({ error: errorMessage(err), transactions: [] }));
  }
  function startBackgroundFunds(forceRefresh = false, { skipPrimary = false } = {}) {
    const gen = ++bgGen;
    bgErrors.clear();
    if (app.demo || backupArchived() || process.env.OCTRA_OFFLINE === '1' || !client) return (bgTask = Promise.resolve());
    const scope = scopeKey();
    const net = client?.network || app.network || 'mainnet';
    const stale = () => gen !== bgGen || scopeKey() !== scope;
    if (net !== 'mainnet' && app.octPriceUsd !== null) {
      app.octPriceUsd = null;
      draw();
    }
    const jobs = [];
    if (net === 'mainnet' && client?.rpc) {
      jobs.push(async () => {
        const q = await fetchOctPrice({ network: 'mainnet', rpc: client.rpc, force: forceRefresh });
        if (!stale() && q?.priceUsd && q.priceUsd !== app.octPriceUsd) {
          app.octPriceUsd = q.priceUsd;
          draw();
        }
      });
    }
    const hasLiveBalance = w => {
      if (w.is_primary && isPresent(app.status?.balance)) return true;
      const cur = getWalletCache(app, app.balances, w);
      return Boolean(cur && isPresent(cur.balance) && !cur.error);
    };
    if (typeof client.getWalletBalance === 'function') {
      for (const w of app.wallets || []) {
        if (!w || w.locked || !w.address || (skipPrimary && w.is_primary) || (!forceRefresh && hasLiveBalance(w))) continue;
        const req = claimBalanceReq(app, w);
        jobs.push(async () => {
          const result = await client.getWalletBalance(w.name);
          if (stale() || !isPresent(result?.balance)) return;
          if (commitWalletBalance(app, w, result, req)) draw();
        });
      }
    }
    const needEnc =
      client.workspaceMode === 'local' &&
      typeof client.getEncryptedBalance === 'function' &&
      app.status &&
      (forceRefresh || app.status.encrypted_status === 'local_offline');
    if (needEnc) {
      jobs.push(async () => {
        const enc = await client.getEncryptedBalance();
        if (stale() || !enc?.ok || !app.status) return;
        Object.assign(app.status, {
          encrypted_balance: enc.encrypted_balance ?? null,
          encrypted_status: enc.status || 'unavailable',
          has_pvac_pubkey: Boolean(enc.has_pvac_pubkey)
        });
        draw();
      });
    }
    if (!jobs.length) return (bgTask = Promise.resolve());
    const queue = jobs.slice();
    const worker = async () => {
      while (queue.length && !stale()) {
        const job = queue.shift();
        try {
          await job();
        } catch (err) {
          bgErrors.set(gen, errorMessage(err));
        }
      }
    };
    const workers = Array.from({ length: Math.min(3, queue.length) }, worker);
    const run = Promise.all(workers).then(() => undefined);
    bgTask = run;
    return run;
  }
  async function load(show, agents) {
    if (backupArchived()) {
      bgGen++;
      app.loading = false;
      ui.busy?.('');
      notify('backup verified. open your encrypted circle or exit to workspaces');
      draw();
      return;
    }
    bgGen++;
    app.loading = true;
    if (show) {
      ui.busy('refreshing workspace');
      app.balances.clear();
      app.tokens.clear();
      app.txHistory.clear();
      for (const w of app.wallets || []) invalidateWalletCaches(app, w);
      if (app.status && (app.workspaceMode === 'local' || client?.workspaceMode === 'local')) {
        app.status.balance = null;
        delete app.status.balance_error;
      }
    }
    const { errors } = app;
    const prevStatus = app.status;
    const read = async (tab, fn) => {
      try {
        await fn();
        delete errors[tab];
      } catch (err) {
        const message = (errors[tab] = errorMessage(err));
        if (tab === 'status') Object.assign(app, { status: null, privacyError: message, privacyClass: '' });
        else update(tab, []);
        if (tab === 'secrets') {
          errors.wallets = message;
          update('wallets', [client.primaryOctraWalletMeta()]);
        }
      }
      draw();
    };
    const agentTask =
      agents &&
      read('agents', async () => {
        const records = await inspectAllAgentsAsync();
        app.customAgents = loadCustomAgents().map(inspectCustomAgent);
        app.agentModels = loadAgentModels();
        update('agents', records);
        const { activeAgent, localModel, computeModel, customAgents } = app;
        const ready = [...records, ...customAgents].some(a => a.id === activeAgent && a.authenticated);
        const available = activeAgent === 'local' ? localModel : activeAgent === 'onchain' ? computeModel : ready;
        if (!available) app.activeAgent = preferCircleOnlyAgent(records, customAgents, localModel, computeModel);
      });
    const limit = Number.MAX_SAFE_INTEGER;
    const status = read('status', async () => {
      const next = await client.getStatus();
      const sameLocal =
        !show &&
        next.workspace_mode === 'local' &&
        prevStatus?.workspace_mode === 'local' &&
        prevStatus.workspace_id === next.workspace_id &&
        prevStatus.network === next.network &&
        prevStatus.address === next.address;
      const primary = client.primaryOctraWalletMeta?.() || app.wallets?.find(w => w.is_primary);
      const cachedPrimary = primary ? getWalletCache(app, app.balances, primary) : null;
      if (sameLocal && !isPresent(next.balance) && !cachedPrimary?.error && isPresent(cachedPrimary?.balance)) {
        next.balance = cachedPrimary.balance;
        if (prevStatus.encrypted_status && prevStatus.encrypted_status !== 'local_offline') {
          next.encrypted_balance = prevStatus.encrypted_balance ?? null;
          next.encrypted_status = prevStatus.encrypted_status;
          next.has_pvac_pubkey = Boolean(prevStatus.has_pvac_pubkey);
        }
      }
      Object.assign(app, { status: next, privacyError: next.privacy_error || '', privacyClass: livePrivacy(null, next) });
      const partial = next.privacy_error || next.balance_error || next.encrypted_error || '';
      if (partial) errors.status = partial;
    });
    const memory = read('memory', async () => {
      const { contexts } = await client.listContexts({ limit });
      const unlocked = slot => contexts.find(c => c.slot === slot && !c.locked);
      applyChatReset(unlocked(CHAT_SESSION_SLOT));
      const routines = unlocked(ROUTINES_SLOT);
      app.routines = routines ? parseRoutinesDoc(routines).routines : [];
      app.runnerStatus = checkLocalRunnerStatus(app.routines, { workspaceId: client?.workspaceId || client?.circleId || '' });
      const visibleNote = ({ slot }) => slot !== CHAT_SESSION_SLOT && slot !== ROUTINES_SLOT && !isChatSyncSlot(slot);
      update('memory', contexts.filter(visibleNote));
    });
    const work = read('handoffs', async () => {
      const { handoffs } = await client.listHandoffs({ status: 'all', limit });
      const wsId = client.workspaceId || client.circleId || '';
      if (wsId) app.handoffReviews = loadHandoffReviews(wsId);
      app.details.clear();
      update('handoffs', handoffs, h => (h.status === 'claimed' ? 2 : Number(h.status === 'open')));
      loadDetail();
    });
    const vault = read('secrets', async () => {
      const { secrets } = await client.listSecrets({ limit });
      const wallets = [client.primaryOctraWalletMeta(), ...secrets.filter(s => s.kind === 'wallet')];
      const next = new Map(wallets.map(w => [w.name, w]));
      for (const old of app.wallets) {
        const w = next.get(old.name);
        if (!w || ['chain', 'address', 'rpc_url'].some(k => w[k] !== old[k])) {
          invalidateWalletCaches(app, old);
          if (w) invalidateWalletCaches(app, w);
        }
      }
      if (show) for (const w of wallets) invalidateWalletCaches(app, w);
      update('wallets', wallets);
      update(
        'secrets',
        secrets.filter(s => s.kind !== 'wallet')
      );
      delete errors.wallets;
      loadDetail();
    });
    await Promise.all([status, memory, work, vault, poll()]);
    let checkedPrimary = false;
    const localLive = (app.workspaceMode === 'local' || client?.workspaceMode === 'local') && process.env.OCTRA_OFFLINE !== '1';
    if (show && localLive && typeof client?.getWalletBalance === 'function' && !backupArchived()) {
      const primary = app.wallets.find(w => w.is_primary) || client.primaryOctraWalletMeta?.();
      if (primary) {
        checkedPrimary = true;
        const req = claimBalanceReq(app, primary);
        const res = await client.getWalletBalance(primary.name).catch(err => ({ error: errorMessage(err) }));
        commitWalletBalance(app, primary, res, req);
        if (res.error) errors.status = res.error;
        else if (!app.status?.privacy_error && !app.status?.encrypted_error) delete errors.status;
      }
    }
    app.loading = false;
    draw();
    startBackgroundFunds(show, { skipPrimary: checkedPrimary });
    await agentTask;
    if (show) {
      const errs = Object.keys(app.errors);
      const msg = app.status?.balance_error
        ? 'balance check failed: ' + app.status.balance_error
        : errs.length
          ? 'unavailable / ' + errs.join(', ')
          : 'workspace refreshed';
      notify(msg, !!errs.length);
    }
    draw();
  }
  async function refresh(show = false, agents = true) {
    if (app.demo) return show ? notify('offline preview') : undefined;
    if (backupArchived()) {
      bgGen++;
      app.loading = false;
      ui.busy?.('');
      notify('backup verified. open your encrypted circle or exit to workspaces');
      draw();
      return show && ui.promptBackupCutover ? ui.promptBackupCutover() : undefined;
    }
    while (refreshing) await refreshing;
    const run = (refreshing = load(show, agents));
    return run.finally(() => refreshing === run && (refreshing = null));
  }
  return { refresh, poll, loadDetail, waitBackground: () => bgTask };
}
