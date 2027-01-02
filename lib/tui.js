import { setImmediate } from 'node:timers';
import { errorMessage } from './errors.js';
import { resetChatState } from './workspace-state.js';
import { isPresent, livePrivacy, exclusive } from './ui-helpers.js';
import { demoWorkspace, createWorkspace, indexOfItem, sections, agentName } from './workspace.js';
import { frame } from './views.js';
import { keyboard, mergeSyncedFeed, cancelled, dialogs } from './tui-loop.js';
import { canDraw, theme, columns, holdScreen, screenEvents, screenTools, enterScreen, externalTerminal } from './terminal.js';
import { field, clean, advanceSpinner } from './terminal.js';
import { isEphemeralChat, loadChatHistory, saveChatHistory, clearChatHistory } from './session.js';
import { getEffectiveSettings, setSetting } from './settings.js';
import { fitsScreen } from './screen-layout.js';
import { runClassicRepl } from './repl.js';
import { syncOctraDocs } from './docs-sync.js';
import { exampleChat } from './chat.js';
import { loadChatSyncPolicy, createChatSyncEngine } from './chat-sync.js';
import { loadAgentModels } from './models.js';
import { createActions } from './actions.js';
import { shutdownPvacWorkers } from './pvac-wasm.js';
import { copySingleFieldToClipboard } from './recovery.js';
import { short } from './portal.js';
import { loadGraduationJournal } from './local-graduate.js';
import { openCircleBackupBriefing } from './wizard-local.js';
export { parseMiniFlags } from './repl.js';
const preview = options =>
  Object.assign(demoWorkspace(options.version), { feed: exampleChat(), showOverview: !options.showChat });
export async function startInteractiveShell(options = {}) {
  if (!canDraw() || options.forceRepl) {
    if (!options.demo) return runClassicRepl(options);
    const rows = frame(preview(options), theme(process.env, false), columns(), 24);
    return console.log(rows.map(line => line.replace('\x00', '').trimEnd()).join('\n'));
  }
  const { client, demo } = options;
  const isLocal = client?.workspaceMode === 'local';
  const [circleId, workspaceId] = [isLocal ? '' : client?.circleId || '', client?.workspaceId || client?.circleId || ''];
  const network = options.network || client?.network || 'mainnet';
  const settings = demo ? null : options.settings || getEffectiveSettings();
  const scope = { network, circleId, owner: client?.signer?.address || '' };
  const mode = demo
    ? 'device'
    : !isLocal && circleId
      ? loadChatSyncPolicy(scope)?.mode || (isEphemeralChat() ? 'memory-only' : 'device')
      : isEphemeralChat()
        ? 'memory-only'
        : 'device';
  const feed = !demo && mode === 'device' ? loadChatHistory(workspaceId) : [];
  const [primary, privacyClass] = [client?.primaryOctraWalletMeta?.(), isLocal ? 'local' : livePrivacy(client)];
  const showOverview = options.showChat ? false : (settings?.show_overview ?? true);
  const app = demo
    ? preview(options)
    : createWorkspace({
        ...options,
        workspaceMode: isLocal ? 'local' : 'circle',
        workspaceId,
        circleId,
        privacyClass,
        primary,
        feed,
        showOverview,
        settings
      });
  if (!demo) {
    app.ephemeralChat = mode === 'memory-only';
    app.agentModels = loadAgentModels();
    const grad = isLocal && workspaceId ? loadGraduationJournal(workspaceId, client?.stateDir) : null;
    if (grad && !grad.cutover_committed)
      app.backupJob = {
        status: 'paused',
        stage: grad.stage || 'paused',
        network: grad.network || network,
        circleId: grad.circle_id || '',
        recoveryFile: '',
        error: 'previous backup interrupted',
        startedAt: grad.started_at_ms || Date.now()
      };
  }
  const release = holdScreen();
  return runScreen(app, { ...options, settings }, network).finally(release);
}
async function runScreen(app, options, network) {
  const { client, settings } = options;
  const wsId = client?.workspaceId || client?.circleId || '';
  const { stdout, t, paint } = screenTools();
  const height = () => Math.max(1, stdout.rows || 24);
  app.mouse = settings ? Boolean(settings.mouse) : process.env.OCTRA_MOUSE === '1';
  let [suspended, finished, working] = [true, false, false];
  let toastTimer, progress, poll, leave, done, activeTask;
  const closed = new Promise(resolve => (done = resolve));
  function draw(force = false) {
    if (suspended || finished) return;
    const [w, h] = [columns(), height()];
    paint(frame(app, t, w, h), w, h, force);
    clearTimeout(progress);
    if (t.motion && app.busy && !app.dialog) progress = setTimeout(advanceSpinner, 100, app, draw);
  }
  const redraw = () => (app.dialog?.review && (app.dialog.scroll = 0), draw(true));
  const start = () =>
    !finished && suspended && ((suspended = false), (leave = enterScreen(onKey, { clicks: true, mouse: app.mouse })), redraw());
  const stop = () => !suspended && ((suspended = true), clearTimeout(progress), leave?.());
  const quit = (exitResult = undefined) => {
    if (finished) return;
    finished = true;
    activeTask?.abort();
    clearTimeout(toastTimer);
    clearInterval(poll);
    app.chatSync?.stop?.();
    if (app.dialog) closeDialog(cancelled);
    for (const run of app.runs.values()) run.abort();
    Object.assign(app, { input: field(), history: [], feed: [] });
    shutdownPvacWorkers().catch(err => process.emitWarning('PVAC shutdown: ' + errorMessage(err)));
    return (stop(), done(exitResult));
  };
  async function subprocess(fn) {
    stop();
    const ignore = () => undefined;
    process.off('SIGINT', quit).on('SIGINT', ignore);
    return externalTerminal(fn).finally(() => (process.off('SIGINT', ignore), !finished && process.on('SIGINT', quit), start()));
  }
  function notify(text, err = false) {
    if (finished) return;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => update({ toast: null }), err ? 6000 : 3400);
    update({ toast: { text: String(text).slice(0, 70), err } });
  }
  const update = patch => (Object.assign(app, patch), draw());
  function feed(kind, text, meta = null) {
    if (finished) return;
    app.feed.push({ kind, text: clean(text, true), ts: new Date().toISOString(), ...meta });
    if (app.feed.length > 500) app.feed.shift();
    if (app.tab === 'home' && app.scroll > 0) app.newLines = true;
    const syncMode = app.chatSyncStatus?.mode || (app.ephemeralChat ? 'memory-only' : 'device');
    if (!app.demo && syncMode === 'device' && !app.ephemeralChat && wsId) saveChatHistory(wsId, app.feed);
  }
  const clearFeed = () => (resetInput(), (app.showOverview = true), !app.demo && wsId && clearChatHistory(wsId));
  const busy = busy => update({ busy });
  function open(tab, id) {
    if (!sections.includes(tab)) return;
    Object.assign(app, { tab, scroll: 0, toast: null });
    if (tab === 'handoffs' && !isPresent(id) && isPresent(app.focusHandoff)) id = app.focusHandoff;
    if (tab === 'agents' && !isPresent(id)) {
      if (app.runs.size === 1) id = app.runs.keys().next().value;
      else if (!isPresent(app.cursor[tab]) && app.activeAgent) id = app.activeAgent;
    }
    if (isPresent(id)) app.cursor[tab] = Math.max(0, indexOfItem(app, tab, id));
    draw();
    actions.loadDetail();
  }
  const dialogUI = dialogs(app, draw, height, () => finished);
  const { closeDialog, dialogKey } = dialogUI;
  const taskSignal = () => activeTask?.signal || null;
  const setCancellable = value => update({ cancellable: Boolean(value) });
  function copyAddress() {
    if (app.demo) return notify('offline preview: sample OCT address not copied', true);
    const primary = app.wallets?.find(w => w.is_primary);
    const addr = clean(primary?.address || app.status?.address || '');
    if (!addr) return notify('OCT address unavailable', true);
    const res = (options.copyField || copySingleFieldToClipboard)(addr);
    return notify(res.ok ? 'copied OCT address ' + short(addr) : res.error || 'clipboard unavailable', !res.ok);
  }
  const needsCutover = () =>
    !finished && app.workspaceMode === 'local' && (app.backupNeedsCutover || app.backupJob?.status === 'complete');
  const promptBackupCutover = () =>
    needsCutover() ? openCircleBackupBriefing({ ...dialogUI, quit, notify, getBackupJob: () => app.backupJob }) : false;
  const maybePromptCutover = () => {
    if (!needsCutover() || app.dialog || working || app.input.text) return;
    setImmediate(() => needsCutover() && !app.dialog && !working && !app.input.text && task(promptBackupCutover).catch(report));
  };
  function startBackgroundBackup(gradPromise, meta = {}) {
    app.backupJob = {
      status: 'running',
      stage: clean(meta.stage || 'deploying encrypted circle'),
      network: meta.net || network,
      circleId: meta.circleId || '',
      recoveryFile: '',
      error: '',
      startedAt: Date.now()
    };
    if (meta.onProgressRef) {
      meta.onProgressRef.fn = stage => {
        if (finished || app.backupJob?.status !== 'running') return;
        app.backupJob.stage = clean(String(stage || 'working'));
        draw();
      };
    }
    draw();
    notify('backup running in background, keep using tabs 1-8');
    gradPromise.then(
      res => {
        if (finished) return;
        const job = {
          status: 'complete',
          stage: 'complete',
          circleId: res.circle_id || '',
          recoveryFile: res.recovery_file || ''
        };
        app.backupJob = { ...app.backupJob, ...job, error: '' };
        app.backupNeedsCutover = true;
        draw();
        notify('backup verified, run /backup to open Circle');
        maybePromptCutover();
      },
      err => {
        if (finished) return;
        const msg = errorMessage(err);
        const grad = client?.workspaceId ? loadGraduationJournal(client.workspaceId, client.stateDir) : null;
        app.backupJob = { ...app.backupJob, status: 'paused', stage: 'paused', circleId: grad?.circle_id || '', error: msg };
        draw();
        notify('backup paused: ' + msg, true);
      }
    );
    return app.backupJob;
  }
  const controls = {
    ...dialogUI,
    draw,
    open,
    notify,
    feed,
    clearFeed,
    busy,
    task,
    quit,
    subprocess,
    height,
    taskSignal,
    setCancellable,
    copyAddress,
    startBackgroundBackup,
    promptBackupCutover,
    getBackupJob: () => app.backupJob,
    setMouse: on => leave?.setMouse(on)
  };
  const actions = createActions(app, { ...options, ...controls, restoreInput: text => resetInput(text) });
  const { find, resetInput, homeKey, browseKey, click } = keyboard(app, actions, controls);
  async function task(fn) {
    if (working || finished) return;
    working = true;
    activeTask = new AbortController();
    try {
      await fn();
    } catch (err) {
      if (err === cancelled || err?.code === 'ERR_CANCELLED' || finished) return;
      const rawMsg = clean(errorMessage(err));
      const hash = err?.tx_hash || '';
      const text = hash && !rawMsg.includes(hash) ? rawMsg + ' (tx_hash: ' + hash + ')' : rawMsg;
      if (app.tab === 'home' || hash) feed('error', text);
      notify(text, true);
      if (hash) {
        const rows = [['tx hash', hash], ...(err?.key_switch_tx ? [['key switch', err.key_switch_tx]] : [])];
        try {
          await dialogUI.info('transaction status', text, rows);
        } catch (dlgErr) {
          if (dlgErr !== cancelled && !finished) notify(clean(errorMessage(dlgErr)), true);
        }
      }
    } finally {
      activeTask = null;
      app.cancellable = false;
      working = false;
      busy('');
      maybePromptCutover();
    }
  }
  function onKey(key) {
    if (finished || suspended) return;
    if (key.name === 'interrupt' || key.name === 'eof') return quit();
    if (key.name === 'togglemouse') {
      app.mouse = !app.mouse;
      leave?.setMouse(app.mouse);
      if (!app.demo) {
        try {
          app.settings = setSetting('mouse', app.mouse);
        } catch (err) {
          report(err);
        }
      }
      return notify(app.mouse ? 'mouse scroll on · ctrl+t to select text' : 'drag to select · ctrl+t for mouse scroll');
    }
    if (key.name === 'redraw') return redraw();
    if (!fitsScreen(columns(), height())) return;
    if (key.name === 'linefeed' && !app.dialog?.multiline) key.name = 'enter';
    if (key.name === 'click') return !app.dialog && !working && click(key);
    if (app.dialog) {
      if (key.name === 'copyaddr' && app.dialog.type === 'info' && app.dialog.copyValue) {
        const res = (options.copyField || copySingleFieldToClipboard)(app.dialog.copyValue);
        const tag = app.dialog.copyLabel || 'OCT';
        const tail = String(app.dialog.copyValue).slice(-6);
        return notify(res.ok ? `copied ${tag} address ...${tail}` : res.error || 'clipboard unavailable', !res.ok);
      }
      dialogKey(key);
      if (!app.dialog) maybePromptCutover();
      return;
    }
    if (working) {
      if ((key.name === 'esc' || key.name === 'escape') && app.cancellable && activeTask) {
        activeTask.abort();
        busy('cancelling...');
      }
      return;
    }
    if (app.toast) {
      clearTimeout(toastTimer);
      app.toast = null;
    }
    if (key.name === 'find') return task(find);
    if (key.name === 'copyaddr') return copyAddress();
    if (key.name === 'text' && /^[1-8]$/.test(key.text) && (app.tab !== 'home' || !app.input.text)) {
      if (key.text === '1') app.showOverview = true;
      return open(sections[Number(key.text) - 1]);
    }
    const out = app.tab === 'home' ? homeKey(key) : browseKey(key);
    if (!app.input.text) maybePromptCutover();
    return out;
  }
  const cleanup = screenEvents(quit, redraw);
  const report = err => notify(errorMessage(err), true);
  try {
    start();
    if (!app.demo) {
      const isLocal = client?.workspaceMode === 'local';
      if (!isLocal && client?.circleId && client?.slotKey) {
        const labelFor = id => agentName(id, app.customAgents);
        const onUpdate = ev => {
          if (finished) return;
          app.chatSyncStatus = ev.status;
          if (ev.externalMode || ev.externalClear) {
            app.ephemeralChat = ev.status.mode === 'memory-only';
            const local = ev.externalMode === 'device' && !ev.externalClear;
            resetChatState(app, local ? loadChatHistory(wsId) : []);
            notify(ev.externalClear ? 'chat cleared on this device' : 'chat sync turned off in another terminal');
          } else if (ev.resetApplied) {
            resetChatState(app, sync.getVisibleFeedEntries());
            notify('cross-device reset applied · earlier messages excluded');
          } else if (ev.prepended?.length || ev.arrived?.length) {
            app.feed = mergeSyncedFeed(app.feed, sync.getVisibleFeedEntries());
            if (app.tab === 'home' && app.scroll > 0) app.newLines = true;
          }
          draw();
        };
        const sync = createChatSyncEngine({
          contextMessages: 20,
          client,
          network,
          labelFor,
          selfHandle: client?.handle || '',
          onNotify: notify,
          onUpdate
        });
        sync.loadOlderPage = exclusive(sync.loadOlderPage, { ok: false, messages: [] });
        Object.assign(app, { chatSync: sync, chatSyncStatus: sync.getStatus() });
        if (app.chatSyncStatus.mode === 'sync') update({ feed: sync.getVisibleFeedEntries() });
        sync.start();
      }
      actions.refresh(false).catch(report);
      if (!isLocal)
        syncOctraDocs({ rpcUrl: client?.rpcUrl || '' }).catch(err => notify('docs sync: ' + clean(errorMessage(err)), true));
      const idle = () => !working && !app.loading && !suspended;
      poll = setInterval(() => idle() && actions.poll().catch(report), 3000);
    }
    return await closed;
  } finally {
    quit();
    cleanup();
  }
}
export { mergeSyncedFeed } from './tui-loop.js';
