import { inspectAllAgentsAsync } from './agents.mjs';
import { sessionCall } from './session.mjs';
import { connected, current, itemId } from './workspace.mjs';

export function createData(app, ui) {
  const { client, draw, notify } = ui;
  let refreshing, polling;
  const requests = new Set();
  const errorText = err => String(err?.message || err);
  function update(tab, records) {
    const id = itemId(tab, app[tab][app.cursor[tab] || 0]);
    app[tab] = records;
    const index = id == null ? -1 : records.findIndex(o => itemId(tab, o) === id);
    app.cursor[tab] = Math.max(0, index);
    if (index < 0 && tab === app.tab) app.scroll = 0;
  }

  async function syncQueue() {
    try {
      const sess = await sessionCall('ping', { passive: true }, undefined, 3000);
      if (sess.circle_id !== client.circleId || sess.address !== client.signer.address || sess.rpc_url !== client.rpcUrl) {
        throw new Error('Another workspace is active. Lock it before starting this agent session.');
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
        'The agent session is locked or unavailable. Run octra unlock to resume approvals.';
    }
    draw();
  }

  function poll() {
    if (app.demo) return Promise.resolve();
    return polling ||= syncQueue().finally(() => { polling = null; });
  }

  function loadDetail() {
    if (app.demo) return;
    if (app.tab === 'handoffs') {
      const h = current(app);
      if (!h || h.locked || !h.notes || requests.has('h:' + h.hid) || app.details.has(h.hid)) return;
      requests.add('h:' + h.hid);
      client.getHandoff(h.hid, true).then(full => {
        if (full && app.handoffs.includes(h)) app.details.set(h.hid, full);
      }).catch(err => notify('handoff notes unavailable. ' + errorText(err), true)).finally(() => {
        requests.delete('h:' + h.hid); draw();
      });
      return;
    }
    if (app.tab === 'wallets' && typeof client?.getWalletHistory === 'function') {
      const w = current(app);
      if (!w || w.locked || !w.address || requests.has('tx:' + w.name) || app.txHistory.has(w.name)) return;
      requests.add('tx:' + w.name);
      app.txHistory.set(w.name, { loading: true, transactions: [] });
      draw();
      client.getWalletHistory(w.name, { limit: 8 }).then(res => {
        if (app.wallets.some(x => x.name === w.name)) app.txHistory.set(w.name, res);
      }).catch(err => {
        if (app.wallets.some(x => x.name === w.name)) app.txHistory.set(w.name, { error: errorText(err), transactions: [] });
      }).finally(() => {
        requests.delete('tx:' + w.name); draw();
      });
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
      update('agents', records);
      if (app.activeAgent === 'local') {
        if (!app.localModel) {
          app.activeAgent = (records.find(connected) || records.find(a => a.authenticated))?.id || (app.computeModel ? 'onchain' : '');
        }
      } else if (app.activeAgent === 'onchain') {
        if (!app.computeModel) {
          app.activeAgent = app.localModel ? 'local' : (records.find(connected) || records.find(a => a.authenticated))?.id || '';
        }
      } else if (!records.some(a => a.id === app.activeAgent && a.authenticated)) {
        app.activeAgent = (app.localModel ? 'local' : '') ||
          (records.find(connected) || records.find(a => a.authenticated))?.id ||
          (app.computeModel ? 'onchain' : '');
      }
    });
    const limit = Number.MAX_SAFE_INTEGER;
    await Promise.all([
      read('status', async () => { app.status = await client.getStatus(); }),
      read('memory', async () => {
        const list = await client.listContexts({ limit });
        update('memory', list.contexts);
      }),
      read('handoffs', async () => {
        const list = await client.listHandoffs({ status: 'all', limit });
        app.details.clear();
        update('handoffs', list.handoffs.sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open')));
        loadDetail();
      }),
      read('secrets', async () => {
        const { secrets } = await client.listSecrets({ limit });
        const primary = client.primaryOctraWalletMeta();
        if (show) app.txHistory.clear();
        update('wallets', [primary, ...secrets.filter(s => s.kind === 'wallet')]);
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
