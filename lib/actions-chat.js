import { resetChatState } from './workspace-state.js';
import { agentName, agentState } from './workspace.js';
import { invalid, items, labels, matchesWorkspace, option as opt, parseSyncCapOu, rows, syncConsent } from './ui-helpers.js';
import { recordRoutineResult } from './routines.js';
import { getAgentModel } from './models.js';
import { runLocalModelTurn } from './local-model.js';
import { AuthError, ValidationError, errorMessage } from './errors.js';
import { DEFAULT_CHAT_SYNC_CAP_OU } from './chat-sync.js';
import { formatOctRaw } from './networks.js';
import { promptLocalUpgradeCta } from './wizard-local.js';
import { launchAgent } from './agents.js';
import {
  activeSocketPath,
  pendingChatReset,
  syncChatReset,
  loadChatHistory,
  setEphemeralChat,
  clearChatHistory
} from './session.js';
export function chatActions(app, ui) {
  const { notify, pick, open, wallet, feed, client, owner, refresh, confirm, busy, ask, info } = ui;
  const guard =
    ui.liveGuard ||
    (fn =>
      (...args) =>
        app.demo ? ui.previewOnly?.('workspace') : fn(...args));
  const isLocal = () => client?.workspaceMode === 'local' || app.workspaceMode === 'local';
  function consumeFolderGrant(grantSnapshot, announce = true) {
    const grant = app.folderGrant;
    if (!grantSnapshot || !grant || grant.path !== grantSnapshot.path) return;
    grant.remainingTurns = Math.max(0, (grant.remainingTurns ?? 1) - 1);
    if (!grant.remainingTurns) {
      app.folderGrant = null;
      if (announce) notify('folder access expired · back to circle-only mode');
    }
  }
  function handoffWorkPrompt(o) {
    const slots = (o.ctx_slots || []).length ? ` linked memory: ${o.ctx_slots.join(', ')}.` : '';
    return `execute handoff #${o.hid}: ${o.title}.${o.summary ? ' ' + o.summary : ''}${slots} use the linked notes, complete the work, add a short checkpoint and mark it done with a verifiable result.`;
  }
  async function recoverSavedHandoff(created, reason) {
    const id = created.hid;
    if (app.dialog || app.input.text || (app.tab !== 'home' && app.tab !== 'handoffs'))
      return notify('handoff #' + id + ' saved · run failed · inspect in the handoffs tab', true);
    const choices = [opt('open', 'inspect #' + id + ' in handoffs'), opt('home', 'back to chat', 'keep it in the queue')];
    const act = await pick('handoff #' + id + ' saved · run failed', choices, errorMessage(reason));
    return act === 'open' ? open('handoffs', id) : open('home');
  }
  function recordUsage(agentId, usage) {
    if (!usage || typeof usage !== 'object') return;
    const { used: count, total_tokens, prompt_tokens = 0, completion_tokens = 0 } = usage;
    const used = Number(count || total_tokens || Number(prompt_tokens) + Number(completion_tokens));
    if (used > 0) app.contextUsage.set(agentId, { used, context_window: Number(usage.context_window || 0) });
  }
  async function reviewNewProposals(knownIds) {
    await ui.poll();
    const created = app.approvals.filter(p => p.status === 'pending' && !knownIds.has(p.id));
    if (!created.length) return;
    const first = created[0];
    if (app.dialog || app.input.text || app.tab !== 'home' || app.busy)
      return notify('review request #' + first.id + ' in approvals');
    if (created.length > 1) notify(created.length + ' requests queued');
    await ui.task(() => wallet.review(first, 'review'));
  }
  function startChatTurn(id, label, prompt, routine, run, { handoff = null, grantSnapshot = null } = {}) {
    ui.rememberActiveAgent(id);
    const knownIds = new Set(app.approvals.map(p => p.id));
    const [recentChat, gen] = [handoff ? [] : app.feed.slice(-20), app.chatGen || 0];
    const controller = new AbortController();
    const { signal } = controller;
    if (routine) app.focusHandoff = null;
    open('home');
    const [source, visibility] = [routine ? 'routine' : handoff ? 'handoff' : 'chat', id === 'local' ? 'local-only' : 'shared'];
    const file = grantSnapshot ? { fileDerived: true, folder: grantSnapshot.label } : {};
    const capture = msg => app.chatSync?.captureMessage?.({ source, visibility, fileDerived: !!grantSnapshot, ...msg });
    const meta = entry => (entry?.id ? { ...file, id: entry.id, gen: entry.msg?.gen } : file);
    const user = capture({ role: 'user', from: client?.handle || 'owner', to: id, text: prompt });
    feed('you / ' + label, prompt, meta(user));
    app.runs.set(id, controller);
    const stillInChat = () => !signal.aborted && (app.chatGen || 0) === gen;
    async function finish() {
      let [status, failure] = ['error', ''];
      try {
        const res = await run({ prompt, recentChat, signal });
        status = res.code ? 'error' : 'ok';
        if (res.code) failure = 'agent exited with code ' + res.code + '.';
        if (stillInChat()) {
          recordUsage(id, res.usage);
          const replyText = res.stdout || res.stderr || 'no reply';
          const msg = { role: 'agent', from: id, to: 'owner', replyTo: user?.id, text: res.stdout };
          feed(res.code ? 'error' : label, replyText, meta(!res.code && res.stdout && user?.queued && capture(msg)));
          if (app.tab !== 'home') notify(label + ' replied on home');
        }
      } catch (err) {
        failure = err;
        if (stillInChat()) feed('error', errorMessage(err));
      } finally {
        if (app.runs.get(id) === controller) app.runs.delete(id);
        consumeFolderGrant(grantSnapshot, !signal.aborted);
      }
      if (!signal.aborted) {
        ui.draw();
        reviewNewProposals(knownIds).catch(err => notify(errorMessage(err), true));
      }
      if (routine) {
        const result = recordRoutineResult(client, routine, signal.aborted ? 'cancelled' : status, owner);
        await result.then(
          r => (app.routines = r),
          err => notify('run status was not saved. ' + errorMessage(err), true)
        );
      }
      if (!signal.aborted) await refresh(false, false);
      if (handoff && failure && stillInChat()) await recoverSavedHandoff(handoff, failure);
    }
    finish().catch(err => typeof err !== 'symbol' && notify(errorMessage(err), true));
  }
  const runLocalPrompt = (promptText, handoff = null, claim = false, routine = null) =>
    runEndpoint(null, promptText, handoff, claim, routine);
  async function runEndpoint(custom, promptText, handoff, claim, routine) {
    const id = custom?.id || 'local',
      label = custom?.label || id;
    if (app.demo) return ui.previewOnly(custom ? label : 'local model');
    if (!custom && !app.localModel) {
      if (!handoff) ui.restoreInput?.('@local ' + promptText);
      return ui.localMenu();
    }
    if (app.runs.has(id))
      throw new ValidationError((custom ? label : 'local model') + ' is working. wait for its reply or stop it.');
    const model = custom && getAgentModel(id, app);
    const chosen = model === 'default' ? custom.manifest.default_model || 'default' : model;
    const config = custom
      ? {
          url: custom.manifest.url,
          model: chosen,
          label,
          max_tool_rounds: 8,
          ...(custom.manifest.allow_insecure && { allow_insecure: true }),
          ...(custom.manifest.context_window && { context_window: custom.manifest.context_window })
        }
      : app.localModel;
    const scope = custom ? { callerScope: 'cloud', agentId: id } : { promptLocalOnly: !handoff && !routine };
    const runner = ui.runLocal || runLocalModelTurn;
    const sessionSock = app.session && matchesWorkspace(app.session, client) ? activeSocketPath() : null;
    const run = turn => runner({ ...turn, client, config, handoff, handoffId: handoff?.hid, claim, sessionSock, ...scope });
    startChatTurn(id, label, promptText, routine, run, { handoff });
  }
  async function runAgent(id, prompt = '', handoff = null, { approved = false, routine = null, draft = prompt } = {}) {
    if (app.demo) return ui.previewOnly(agentName(id, app.customAgents));
    const preserveDraft = !handoff && !routine ? draft : '';
    let gate;
    try {
      gate = await ui.ensureDispatchAccess(id, { preserveDraft });
    } catch (err) {
      if (preserveDraft) ui.restoreInput?.(preserveDraft);
      throw err;
    }
    if (!gate) return;
    const { agentId: targetId, access } = gate;
    const custom = (app.customAgents || []).find(a => a.id === targetId);
    const label = agentName(targetId, app.customAgents);
    const target = custom || app.agents.find(a => a.id === targetId);
    if (targetId === 'local' && !app.localModel) return ui.localMenu();
    if (targetId !== 'local' && !target) invalid('choose an agent in the agents tab');
    if (targetId !== 'local' && !target.authenticated) return (open('agents', targetId), notify(agentState(target), true));
    if (app.runs.has(targetId))
      throw new ValidationError(label + ' is working. stop the prompt in the agents tab or wait for a reply.');
    if (!handoff && !(await ui.maybeWarnFileDerived(targetId))) return;
    const claim = Boolean(handoff && (handoff.status === 'open' || handoff.lease_expired));
    const details = claim && [['handoff', '#' + handoff.hid + ' ' + handoff.title]];
    if (claim && !approved && !(await confirm('run ' + label, details, 'claim and run'))) return;
    if (handoff) app.focusHandoff = handoff.hid;
    if (targetId === 'local' || custom?.manifest?.type === 'openai') {
      const text = prompt || (handoff ? handoffWorkPrompt(handoff) : 'summarize workspace status.');
      return runEndpoint(custom, text, handoff, claim, routine);
    }
    const grantSnapshot = access.grant ? { ...access.grant } : null;
    const { cloudCliPath, launch = launchAgent } = ui;
    const context = { client, cloudCliPath, handoffId: handoff?.hid, claim, printMode: !!prompt };
    const args = { ...context, folderGrant: grantSnapshot, allowUnrestricted: app.unrestrictedAgents?.has(targetId) };
    const run = turn => launch(targetId, { ...args, ...turn });
    if (prompt) return startChatTurn(targetId, label, prompt, routine, run, { handoff, grantSnapshot });
    const rows = [
      ['context', handoff ? 'handoff #' + handoff.hid : 'recent eligible chat'],
      ...(grantSnapshot ? [['folder', grantSnapshot.path + ' (' + grantSnapshot.mode + ')']] : [])
    ];
    const hint = 'this opens the agent CLI here. exit that session to return to octra.';
    if (!(await confirm('open ' + label, rows, 'open session', hint))) return;
    ui.rememberActiveAgent(targetId);
    let res;
    try {
      res = await ui.subprocess(() => run({ recentChat: handoff ? [] : app.feed.slice(-20) }));
    } finally {
      consumeFolderGrant(grantSnapshot, true);
    }
    if (res.code) notify(label + ' exited with code ' + res.code, true);
    await refresh(false, false);
  }
  function applyLocalChatClear() {
    resetChatState(app);
    app.folderGrant = null;
    app.fileWarnedProviders.clear();
    ui.clearFeed?.();
    open('home');
    return app.chatSync?.clearLocal?.() || { cancelled: 0, inflight_tx: null };
  }
  async function resetAllDevicesChat() {
    if (app.demo) return ui.previewOnly('cross-device chat reset');
    if (client?.workspaceMode === 'local') return promptLocalUpgradeCta(ui, 'cross-device chat reset');
    if (app.runs.size) return notify('stop active prompts in the agents tab before resetting chat.', true);
    const pending = pendingChatReset(client.circleId) || app.pendingResetTx;
    if (pending) {
      const options = [opt('check', 'check receipt without resending'), opt('cancel', 'back')];
      if ((await pick('pending cross-device reset receipt', options, pending)) !== 'check') return;
    } else {
      const keep = 'notes, decisions, handoffs, wallets, secrets and past onchain history';
      const cost = '~0.001 OCT (1 encrypted circle write)';
      const rows = Object.entries({ cost, circle: client.circleId, slot: 'chat/session', keep });
      const warning = 'clears local chat immediately and starts a new session on all devices.';
      if (!(await confirm('reset chats on all devices', rows, 'write cross-device reset', warning))) return;
      app.chatSync?.beginSharedReset?.();
      applyLocalChatClear();
    }
    busy(pending ? 'checking reset transaction receipt' : 'writing cross-device reset marker');
    try {
      const { ok, state, tx_hash, session_epoch, cleared_at } = await syncChatReset(client, { agent: owner, pending });
      app.pendingResetTx = ok || state === 'failed' ? null : tx_hash || pending;
      if (state === 'failed') {
        app.chatSync?.failSharedReset?.('cross-device reset failed');
        return notify('reset failed · no retry sent', true);
      }
      const message = pending ? 'receipt pending · no retry sent' : 'local chat cleared · check receipt with /reset-devices';
      if (!ok) return notify(message, true);
      if (!pending) app.chatSession = { session_epoch, cleared_at, cleared_by: owner };
      await app.chatSync?.completeSharedReset?.();
      await ui.saved('cross-device reset confirmed · ' + String(tx_hash || '').slice(0, 12));
    } catch (err) {
      if (!pending) app.chatSync?.failSharedReset?.(errorMessage(err));
      notify((pending ? 'receipt check failed · ' : 'local chat cleared · ') + errorMessage(err), true);
    }
  }
  async function clearChat({ quick = false } = {}) {
    if (app.runs.size) return notify('stop the prompt or wait for it to finish before clearing chat.', true);
    const localDesc = isLocal() ? 'clears chat history on this device' : 'cancels unsent messages and keeps circle work';
    const modes = [
      opt('local', 'clear on this device (0 OCT)', localDesc),
      opt('ephemeral', app.ephemeralChat ? 'restore local history' : 'enable memory-only chat'),
      !app.demo && !isLocal() && opt('devices', 'reset all devices (paid circle transaction)')
    ].filter(Boolean);
    const desc = isLocal() ? 'local workspace chat stays on this device' : 'onchain history cannot be erased';
    const choice = quick ? 'local' : await pick('clear chat', modes, desc);
    if (choice === 'devices') return resetAllDevicesChat();
    if (choice === 'ephemeral')
      return app.demo ? (app.ephemeralChat = !app.ephemeralChat) : switchChatMode(app.ephemeralChat ? 'device' : 'memory-only');
    if (choice === 'local') {
      const c = applyLocalChatClear();
      const suffix = c.inflight_tx ? 'submitted tx ' + String(c.inflight_tx).slice(0, 12) : c.cancelled + ' unsent cancelled';
      notify('chat cleared locally (0 OCT) · ' + suffix);
    }
  }
  async function switchChatMode(mode, options) {
    const sync = app.chatSync;
    const previous = sync?.getStatus?.() || { mode: app.ephemeralChat ? 'memory-only' : 'device' };
    const changing = previous.mode !== mode;
    if (changing && app.runs?.size)
      return (notify('wait for replies or stop the agents before switching chat modes', true), false);
    const wsId = client?.workspaceId || client?.circleId || '';
    if (changing && mode === 'memory-only' && (previous.queued || app.feed.length || (wsId && loadChatHistory(wsId).length))) {
      const rows = [
        ['this device', 'removes the local chat file, encrypted cache and unsent queue'],
        ...(!isLocal() ? [['circle', 'confirmed history stays onchain. submitted writes can still confirm.']] : [])
      ];
      if (!(await confirm('start memory-only chat', rows, 'clear and continue'))) return false;
    }
    sync?.setMode?.(mode, options);
    app.ephemeralChat = mode === 'memory-only';
    setEphemeralChat(app.ephemeralChat);
    if (app.ephemeralChat && wsId) clearChatHistory(wsId);
    if (changing) {
      const feed = mode === 'sync' ? sync.getVisibleFeedEntries() : mode === 'device' ? loadChatHistory(wsId) : [];
      resetChatState(app, feed);
    }
    return true;
  }
  const chatSyncMenu = guard(async (raw = '') => {
    if (isLocal()) return promptLocalUpgradeCta(ui, 'encrypted chat sync');
    const sync = app.chatSync;
    if (!sync) invalid('chat sync requires an unlocked circle session', AuthError);
    const st = sync.getStatus();
    const [sub, ...args] = raw.trim().toLowerCase().split(/\s+/);
    const [tail, value] = [args.join(' '), formatOctRaw(st.max_budget_ou || DEFAULT_CHAT_SYNC_CAP_OU)];
    const cap = async () => parseSyncCapOu(tail || (await ask('spending cap in OCT', 'at least 0.001 OCT', { value })));
    if (sub === 'cap') return (sync.setBudgetCap(await cap(), { resume: true }), notify('chat sync cap updated'));
    let mode = { off: 'device', device: 'device', 'memory-only': 'memory-only', ephemeral: 'memory-only' }[sub];
    if (['enable', 'on', 'mode'].includes(sub) || (!sub && st.mode !== 'sync')) {
      if (tail) parseSyncCapOu(tail);
      const modes = {
        sync: 'encrypted circle sync (paid writes)',
        device: 'this device only (free)',
        'memory-only': 'memory-only (no disk)'
      };
      mode = await pick('chat persistence mode', labels(modes));
    }
    if (mode === 'sync') {
      const capOu = await cap();
      const hint = 'eligible new turns sync in the background. enable separately on each device.';
      if (!(await confirm('enable encrypted circle chat sync', syncConsent(capOu), 'enable encrypted sync', hint))) return;
      return (await switchChatMode(mode, { maxBudgetOu: capOu })) && notify('encrypted circle chat sync enabled');
    }
    if (mode) return switchChatMode(mode);
    if (sub === 'status')
      return info('chat sync · ' + st.badge, st.pause_reason || '', rows({ ...st, inflight: st.inflight?.tx_hash }));
    if (sub === 'pause') sync.pause('paused by owner');
    else if (['retry', 'resume'].includes(sub)) sync.resume({ retryUnknown: sub === 'retry' });
    else if (['now', 'pull', 'flush'].includes(sub)) {
      busy('syncing encrypted chat');
      await (await sync.pull(), sync.flush());
    } else if (sub === 'older') {
      const r = await sync.loadOlderPage();
      return notify(r.ok ? 'loaded ' + r.messages.length + ' messages' : r.reason);
    } else {
      const menu = items(`now ${st.paused ? 'resume' : 'pause'} retry cap older status mode`);
      return chatSyncMenu(await pick('chat sync · ' + st.badge, menu, st.pause_reason));
    }
    notify('chat sync · ' + sync.getStatus().badge);
  });
  return {
    handoffWorkPrompt,
    recoverSavedHandoff,
    runLocalPrompt,
    runAgent,
    clearChat,
    switchChatMode,
    resetAllDevicesChat,
    chatSyncMenu
  };
}
