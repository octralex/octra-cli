import { errorMessage } from './errors.js';
import { resetChatState } from './workspace-state.js';
import { isPresent, livePrivacy, exclusive } from './ui-helpers.js';
import { demoWorkspace, createWorkspace, indexOfItem, sections, agentName } from './workspace.js';
import { frame } from './views.js';
import { keyboard, mergeSyncedFeed, cancelled, dialogs } from './tui-loop.js';
import { canDraw, theme, columns, holdScreen, screenEvents, screenTools, enterScreen, externalTerminal } from './terminal.js';
import { field, clean, advanceSpinner } from './terminal.js';
import { isEphemeralChat, loadChatHistory, saveChatHistory, clearChatHistory } from './session.js';
import { fitsScreen } from './screen-layout.js';
import { runClassicRepl } from './repl.js';
import { syncOctraDocs } from './docs-sync.js';
import { exampleChat } from './chat.js';
import { loadChatSyncPolicy, createChatSyncEngine } from './chat-sync.js';
import { loadAgentModels } from './models.js';
import { createActions } from './actions.js';
export { parseMiniFlags } from './repl.js';
const preview = options =>
  Object.assign(demoWorkspace(options.version), { feed: exampleChat(), showOverview: !options.showChat });
export async function startInteractiveShell(options = {}) {
  if (!canDraw() || options.forceRepl) {
    if (!options.demo) return runClassicRepl(options);
    const rows = frame(preview(options), theme(process.env, false), columns(), 24);
    return console.log(rows.map(line => line.replace('\x00', '').trimEnd()).join('\n'));
  }
  const { client, demo } = options,
    circleId = client?.circleId || '';
  const network = options.network || client?.network || 'devnet';
  const scope = { network, circleId, owner: client?.signer?.address || '' };
  const mode = demo ? 'device' : (circleId && loadChatSyncPolicy(scope)?.mode) || (isEphemeralChat() ? 'memory-only' : 'device');
  const feed = !demo && mode === 'device' ? loadChatHistory(circleId) : [];
  const [primary, privacyClass] = [client?.primaryOctraWalletMeta?.(), livePrivacy(client)];
  const app = demo ? preview(options) : createWorkspace({ ...options, circleId, privacyClass, primary, feed });
  if (!demo) {
    app.ephemeralChat = mode === 'memory-only';
    app.agentModels = loadAgentModels();
  }
  const release = holdScreen();
  return runScreen(app, options, network).finally(release);
}
async function runScreen(app, options, network) {
  const { client } = options;
  const { stdout, t, paint } = screenTools();
  const height = () => Math.max(1, stdout.rows || 24);
  app.mouse = process.env.OCTRA_MOUSE !== '0';
  let [suspended, finished, working] = [true, false, false];
  let toastTimer, progress, poll, leave, done;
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
  const quit = () => {
    if (finished) return;
    finished = true;
    clearTimeout(toastTimer);
    clearInterval(poll);
    app.chatSync?.stop?.();
    if (app.dialog) closeDialog(cancelled);
    for (const run of app.runs.values()) run.abort();
    Object.assign(app, { input: field(), history: [], feed: [] });
    return (stop(), done());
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
    app.feed.push({ kind, text: clean(text, true), ts: new Date().toISOString(), ...meta });
    if (app.feed.length > 500) app.feed.shift();
    if (app.tab === 'home' && app.scroll > 0) app.newLines = true;
    const syncMode = app.chatSyncStatus?.mode || (app.ephemeralChat ? 'memory-only' : 'device');
    if (!app.demo && syncMode === 'device' && !app.ephemeralChat && client?.circleId) saveChatHistory(client.circleId, app.feed);
  }
  const clearFeed = () => (
    resetInput(),
    (app.showOverview = true),
    !app.demo && client?.circleId && clearChatHistory(client.circleId)
  );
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
  const controls = { ...dialogUI, draw, open, notify, feed, clearFeed, busy, task, quit, subprocess, height };
  const actions = createActions(app, { ...options, ...controls, restoreInput: text => resetInput(text) });
  const { find, resetInput, homeKey, browseKey, click } = keyboard(app, actions, controls);
  async function task(fn) {
    if (working || finished) return;
    working = true;
    try {
      await fn();
    } catch (err) {
      if (err === cancelled || finished) return;
      const text = clean(errorMessage(err));
      if (app.tab === 'home') feed('error', text);
      notify(text, true);
    } finally {
      working = false;
      busy('');
    }
  }
  function onKey(key) {
    if (finished || suspended) return;
    if (key.name === 'interrupt' || key.name === 'eof') return quit();
    if (key.name === 'togglemouse') {
      app.mouse = !app.mouse;
      leave?.setMouse(app.mouse);
      return notify(app.mouse ? 'mouse scroll on · ctrl+t to select text' : 'drag to select · ctrl+t for mouse scroll');
    }
    if (key.name === 'redraw') return redraw();
    if (!fitsScreen(columns(), height())) return;
    if (key.name === 'linefeed' && !app.dialog?.multiline) key.name = 'enter';
    if (key.name === 'click') return !app.dialog && !working && click(key);
    if (app.dialog) return dialogKey(key);
    if (working) return;
    if (app.toast) {
      clearTimeout(toastTimer);
      app.toast = null;
    }
    if (key.name === 'find') return task(find);
    if (key.name === 'text' && /^[1-7]$/.test(key.text) && (app.tab !== 'home' || !app.input.text)) {
      if (key.text === '1') app.showOverview = true;
      return open(sections[Number(key.text) - 1]);
    }
    return app.tab === 'home' ? homeKey(key) : browseKey(key);
  }
  const cleanup = screenEvents(quit, redraw);
  const report = err => notify(errorMessage(err), true);
  try {
    start();
    if (!app.demo) {
      if (client?.circleId && client?.slotKey) {
        const labelFor = id => agentName(id, app.customAgents);
        const onUpdate = ev => {
          if (finished) return;
          app.chatSyncStatus = ev.status;
          if (ev.externalMode || ev.externalClear) {
            app.ephemeralChat = ev.status.mode === 'memory-only';
            const local = ev.externalMode === 'device' && !ev.externalClear;
            resetChatState(app, local ? loadChatHistory(client.circleId) : []);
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
        const sync = createChatSyncEngine({ contextMessages: 20, client, network, labelFor, onNotify: notify, onUpdate });
        sync.loadOlderPage = exclusive(sync.loadOlderPage, { ok: false, messages: [] });
        Object.assign(app, { chatSync: sync, chatSyncStatus: sync.getStatus() });
        if (app.chatSyncStatus.mode === 'sync') update({ feed: sync.getVisibleFeedEntries() });
        sync.start();
      }
      actions.refresh(false).catch(report);
      syncOctraDocs({ rpcUrl: client?.rpcUrl || '' }).catch(err => notify('docs sync: ' + clean(errorMessage(err)), true));
      const idle = () => !working && !app.loading && !suspended;
      poll = setInterval(() => idle() && actions.poll().catch(report), 3000);
    }
    await closed;
  } finally {
    quit();
    cleanup();
  }
}
export { mergeSyncedFeed } from './tui-loop.js';
