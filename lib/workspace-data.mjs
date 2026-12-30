import { inspectAllAgentsAsync } from './agents.mjs';
import { CHAT_SESSION_SLOT, isChatSyncSlot } from './client.mjs';
import { deriveChatGeneration } from './chat-sync.mjs';
import { inspectCustomAgent, loadCustomAgents } from './custom-agents.mjs';
import { checkLocalRunnerStatus, parseRoutinesDoc, ROUTINES_SLOT } from './routines.mjs';
import { loadHandoffReviews, saveChatHistory, sessionCall } from './session.mjs';
import { field } from './terminal.mjs';
import { summarizeResumeWork } from './resume.mjs';
import { current, itemId, preferCircleOnlyAgent, sectionItems } from './workspace.mjs';

export function createData(app, ui) {
  const { client, draw, notify } = ui;
  let refreshing, polling;
  const requests = new Set();
  const errorText = err => String(err?.message || err);
  function applyChatReset(record) {
    if (!record?.body) return;
    let reset;
    try { reset = JSON.parse(record.body); } catch { return; }
    const cutoff = Date.parse(reset?.cleared_at);
    if (!Number.isFinite(cutoff)) return;
    const nextGen = deriveChatGeneration(record);
    const prior = app.chatSession;
    const syncActive = app.chatSync?.getStatus?.()?.mode === 'sync';
    if (syncActive) {
      if (prior && prior.gen === nextGen) return;
      app.chatSession = { ...reset, gen: nextGen };
      app.chatSync.pull().catch(() => {});
      return;
    }
    if (prior && (reset.session_epoch <= prior.session_epoch || cutoff < Date.parse(prior.cleared_at))) return;
    app.chatSession = { ...reset, gen: nextGen };
    const kept = app.feed.filter(item => {
      if (item.gen && nextGen) return item.gen === nextGen;
      return Date.parse(item.ts) > cutoff;
    });
    if (kept.length === app.feed.length && !prior) return;
    app.chatGen++;
    app.focusHandoff = null;
    app.contextUsage.clear();
    app.history = [];
    if (app.historyPos >= 0) app.input = field(app.draft || '');
    app.historyPos = -1;
    app.draft = '';
    app.feed = kept;
    app.scroll = 0;
    if (client?.circleId && !app.ephemeralChat) saveChatHistory(client.circleId, kept);
    notify('cross-device reset applied from circle. earlier messages are out of context.');
  }
  function update(tab, records) {
    const id = itemId(tab, sectionItems(app, tab)[app.cursor[tab] || 0]);
    app[tab] = records;
    const index = id == null ? -1 : sectionItems(app, tab).findIndex(o => itemId(tab, o) === id);
    app.cursor[tab] = Math.max(0, index);
    if (index < 0 && tab === app.tab) app.scroll = 0;
  }

  async function syncQueue() {
    try {
      const sess = await sessionCall('ping', { passive: true }, undefined, 3000);
      if (sess.circle_id !== client.circleId || sess.address !== client.signer.address || sess.rpc_url !== client.rpcUrl) {
        throw new Error('another workspace is active. lock it before starting this agent session.');
      }
      const list = await sessionCall('wallet_proposals', { status: 'all', session_id: sess.session_id, passive: true }, undefined, 3000);
      const ps = list.proposals || [];
      const added = app.session && ps.find(p => p.status === 'pending' && !app.approvals.some(old => old.id === p.id));
      app.session = sess;
      delete app.errors.approvals;
      update('approvals', ps.sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending')));
      if (added) notify('request #' + added.id + ' is ready in approvals');
    } catch (err) {
      app.session = null;
      update('approvals', []);
      app.errors.approvals = /another workspace/i.test(errorText(err)) ? errorText(err) :
        'the agent session is locked or unavailable. run octra unlock to resume approvals.';
    }
    draw();
  }

  function poll() {
    if (app.demo) return Promise.resolve();
    return polling ||= syncQueue().finally(() => { polling = null; });
  }

  function fetchHandoffDetail(h) {
    if (app.demo || !h || h.locked || requests.has('h:' + h.hid) || app.details.has(h.hid)) return;
    if (!h.notes && h.status !== 'done') return;
    requests.add('h:' + h.hid);
    client.getHandoff(h.hid, true).then(full => {
      if (full && app.handoffs.includes(h)) app.details.set(h.hid, full);
    }).catch(err => notify('handoff notes unavailable. ' + errorText(err), true)).finally(() => {
      requests.delete('h:' + h.hid); draw();
    });
  }

  function loadDetail() {
    if (app.demo) return;
    if (app.tab === 'handoffs') {
      fetchHandoffDetail(current(app));
      return;
    }
    if (app.tab === 'home') {
      const topJob = summarizeResumeWork(app).primaryJob?.raw;
      if (topJob) fetchHandoffDetail(topJob);
      return;
    }
    if (app.tab === 'wallets' && typeof client?.getWalletHistory === 'function') {
      const w = current(app);
      if (!w || w.locked || !w.address || app.txHistory.has(w.name)) return;
      const pending = { loading: true, transactions: [] };
      app.txHistory.set(w.name, pending);
      draw();
      const save = result => {
        if (app.txHistory.get(w.name) !== pending) return;
        app.txHistory.set(w.name, result);
        draw();
      };
      client.getWalletHistory(w.name, { limit: 8 }).then(save, err => save({ error: errorText(err), transactions: [] }));
    }
  }

  async function load(show, agents) {
    app.loading = true;
    if (show) ui.busy('refreshing workspace');
    const read = async (tab, fn) => {
      try {
        await fn();
        delete app.errors[tab];
      } catch (err) {
        app.errors[tab] = errorText(err);
        if (tab === 'status') app.status = null;
        else update(tab, []);
      }
      draw();
    };
    const agentTask = agents && read('agents', async () => {
      const records = await inspectAllAgentsAsync();
      app.customAgents = loadCustomAgents().map(inspectCustomAgent);
      update('agents', records);
      const isCustom = app.customAgents.some(a => a.id === app.activeAgent && a.authenticated);
      if (app.activeAgent === 'local') {
        if (!app.localModel) {
          app.activeAgent = preferCircleOnlyAgent(records, app.customAgents, null, app.computeModel);
        }
      } else if (app.activeAgent === 'onchain') {
        if (!app.computeModel) {
          app.activeAgent = preferCircleOnlyAgent(records, app.customAgents, app.localModel, null);
        }
      } else if (!isCustom && !records.some(a => a.id === app.activeAgent && a.authenticated)) {
        app.activeAgent = preferCircleOnlyAgent(records, app.customAgents, app.localModel, app.computeModel);
      }
    });
    const limit = Number.MAX_SAFE_INTEGER;
    await Promise.all([
      read('status', async () => { app.status = await client.getStatus(); }),
      read('memory', async () => {
        const list = await client.listContexts({ limit });
        const chatMeta = list.contexts.find(c => c.slot === CHAT_SESSION_SLOT && !c.locked);
        applyChatReset(chatMeta);
        const routinesCtx = list.contexts.find(c => c.slot === ROUTINES_SLOT && !c.locked);
        app.routines = routinesCtx ? parseRoutinesDoc(routinesCtx).routines : [];
        app.runnerStatus = checkLocalRunnerStatus(app.routines);
        update('memory', list.contexts.filter(c => c.slot !== CHAT_SESSION_SLOT && c.slot !== ROUTINES_SLOT && !isChatSyncSlot(c.slot)));
      }),
      read('handoffs', async () => {
        const list = await client.listHandoffs({ status: 'all', limit });
        if (client?.circleId) app.handoffReviews = loadHandoffReviews(client.circleId);
        app.details.clear();
        update('handoffs', list.handoffs.sort((a, b) => Number(b.status === 'claimed') - Number(a.status === 'claimed') || Number(b.status === 'open') - Number(a.status === 'open')));
        loadDetail();
      }),
      read('secrets', async () => {
        const { secrets } = await client.listSecrets({ limit });
        const primary = client.primaryOctraWalletMeta();
        const wallets = [primary, ...secrets.filter(s => s.kind === 'wallet')];
        if (show) app.txHistory.clear();
        else {
          const next = new Map(wallets.map(w => [w.name, w]));
          for (const old of app.wallets) {
            const w = next.get(old.name);
            if (!w || w.chain !== old.chain || w.address !== old.address || w.rpc_url !== old.rpc_url) {
              app.txHistory.delete(old.name);
            }
          }
        }
        update('wallets', wallets);
        update('secrets', secrets.filter(s => s.kind !== 'wallet'));
        delete app.errors.wallets;
        loadDetail();
      }).then(() => {
        if (app.errors.secrets) {
          app.errors.wallets = app.errors.secrets;
          update('wallets', [client.primaryOctraWalletMeta()]);
        }
      }), poll()
    ]);
    app.loading = false;
    draw();
    await agentTask;
    if (show) {
      const errors = Object.keys(app.errors);
      notify(errors.length ? 'unavailable / ' + errors.join(', ') : 'workspace refreshed', !!errors.length);
    }
    draw();
  }

  async function refresh(show = false, agents = true) {
    if (app.demo) { if (show) notify('offline preview'); return; }
    if (refreshing) await refreshing;
    refreshing = load(show, agents);
    try { await refreshing; }
    finally { refreshing = null; }
  }
  return { refresh, poll, loadDetail };
}
