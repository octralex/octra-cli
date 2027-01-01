import { matchesWorkspace, isPresent, livePrivacy } from './ui-helpers.js';
import { AuthError, errorMessage } from './errors.js';
import { inspectAllAgentsAsync } from './agents.js';
import { CHAT_SESSION_SLOT, isChatSyncSlot } from './agent-names.js';
import { deriveChatGeneration } from './chat-sync.js';
import { inspectCustomAgent, loadCustomAgents } from './custom-agents.js';
import { loadAgentModels } from './models.js';
import { checkLocalRunnerStatus, parseRoutinesDoc, ROUTINES_SLOT } from './routines.js';
import { loadHandoffReviews, saveChatHistory, sessionCall } from './session.js';
import { field } from './terminal.js';
import { summarizeResumeWork } from './resume.js';
import { current, itemId, preferCircleOnlyAgent, indexOfItem } from './workspace.js';
import { resetChatState } from './workspace-state.js';
export function createData(app, ui) {
  const { client, draw, notify } = ui;
  let refreshing, polling;
  const requests = new Set();
  const report = err => notify(errorMessage(err), true);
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
    if (client?.circleId && !app.ephemeralChat) saveChatHistory(client.circleId, kept);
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
      const ps = (await read('wallet_proposals', { status: 'all', session_id: sess.session_id })).proposals || [];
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
  const poll = async () => (app.demo ? undefined : (polling ??= syncQueue().finally(() => (polling = null))));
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
    if (app.demo) return;
    if (app.tab === 'handoffs') return fetchHandoffDetail(current(app));
    if (app.tab === 'home') return fetchHandoffDetail(summarizeResumeWork(app).primaryJob?.raw);
    if (app.tab !== 'wallets' || typeof client?.getWalletHistory !== 'function') return;
    const w = current(app);
    if (!w || w.locked || !w.address || app.txHistory.has(w.name)) return;
    const pending = { loading: true, transactions: [] };
    app.txHistory.set(w.name, pending);
    draw();
    const save = r => app.txHistory.get(w.name) === pending && (app.txHistory.set(w.name, r), draw());
    client.getWalletHistory(w.name, { limit: 8 }).then(save, err => save({ error: errorMessage(err), transactions: [] }));
  }
  async function load(show, agents) {
    app.loading = true;
    if (show) ui.busy('refreshing workspace');
    const { errors } = app;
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
      const status = await client.getStatus();
      Object.assign(app, { status, privacyError: status.privacy_error || '', privacyClass: livePrivacy(null, status) });
      const partial = status.privacy_error || status.balance_error || status.encrypted_error || '';
      if (partial) errors.status = partial;
    });
    const memory = read('memory', async () => {
      const { contexts } = await client.listContexts({ limit });
      const unlocked = slot => contexts.find(c => c.slot === slot && !c.locked);
      applyChatReset(unlocked(CHAT_SESSION_SLOT));
      const routines = unlocked(ROUTINES_SLOT);
      app.routines = routines ? parseRoutinesDoc(routines).routines : [];
      app.runnerStatus = checkLocalRunnerStatus(app.routines);
      const visibleNote = ({ slot }) => slot !== CHAT_SESSION_SLOT && slot !== ROUTINES_SLOT && !isChatSyncSlot(slot);
      update('memory', contexts.filter(visibleNote));
    });
    const work = read('handoffs', async () => {
      const { handoffs } = await client.listHandoffs({ status: 'all', limit });
      if (client.circleId) app.handoffReviews = loadHandoffReviews(client.circleId);
      app.details.clear();
      update('handoffs', handoffs, h => (h.status === 'claimed' ? 2 : Number(h.status === 'open')));
      loadDetail();
    });
    const vault = read('secrets', async () => {
      const { secrets } = await client.listSecrets({ limit });
      const wallets = [client.primaryOctraWalletMeta(), ...secrets.filter(s => s.kind === 'wallet')];
      if (show) app.txHistory.clear();
      else {
        const next = new Map(wallets.map(w => [w.name, w]));
        for (const old of app.wallets) {
          const w = next.get(old.name);
          if (!w || ['chain', 'address', 'rpc_url'].some(k => w[k] !== old[k])) app.txHistory.delete(old.name);
        }
      }
      update('wallets', wallets);
      update(
        'secrets',
        secrets.filter(s => s.kind !== 'wallet')
      );
      delete errors.wallets;
      loadDetail();
    });
    await Promise.all([status, memory, work, vault, poll()]);
    app.loading = false;
    draw();
    await agentTask;
    if (show) {
      const errs = Object.keys(app.errors);
      notify(errs.length ? 'unavailable / ' + errs.join(', ') : 'workspace refreshed', !!errs.length);
    }
    draw();
  }
  async function refresh(show = false, agents = true) {
    if (app.demo) return show ? notify('offline preview') : undefined;
    while (refreshing) await refreshing;
    const run = (refreshing = load(show, agents));
    return run.finally(() => refreshing === run && (refreshing = null));
  }
  return { refresh, poll, loadDetail };
}
