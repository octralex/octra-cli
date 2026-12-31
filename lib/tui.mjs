import { fitsScreen } from './screen-layout.mjs';
import { canDraw, clean, columns, createPainter, edit, enterScreen, externalTerminal, field, holdScreen, screenTheme, theme } from './terminal.mjs';
import { chatPreview, exampleChat } from './chat.mjs';
import { createChatSyncEngine, loadChatSyncPolicy } from './chat-sync.mjs';
import { runClassicRepl } from './repl.mjs';
import { clearChatHistory, isEphemeralChat, loadActiveAgent, loadChatHistory, saveChatHistory } from './session.mjs';
import { agentName, createWorkspace, current, demoWorkspace, itemId, jumpList, newActions, nextAction, relatedRequests, sectionItems, sections } from './workspace.mjs';
import { dialogItems, frame } from './views.mjs';
import { syncOctraDocs } from './docs-sync.mjs';
import { createActions } from './actions.mjs';

export { parseMiniFlags } from './repl.mjs';

const rotate = (index, by, size) => size ? (index + by + size) % size : 0;
const cancelled = Symbol('cancelled');

export function mergeSyncedFeed(feed, ordered) {
  const position = new Map(ordered.map((m, i) => [m.id, i]));
  const existing = new Map(feed.filter(m => m.id).map(m => [m.id, m]));
  const result = [];
  let next = 0;
  function through(last) {
    while (next <= last) {
      const row = ordered[next++];
      result.push(existing.get(row.id) || row);
    }
  }
  for (const row of feed) {
    const index = position.get(row.id);
    if (index == null) result.push(row);
    else through(index);
  }
  through(ordered.length - 1);
  return result;
}

function preview(options) {
  const app = demoWorkspace(options.version);
  app.feed = exampleChat();
  app.showOverview = !options.showChat;
  return app;
}

export async function startInteractiveShell(options = {}) {
  if (!canDraw() || options.forceRepl) {
    if (!options.demo) return runClassicRepl(options);
    const app = preview(options);
    const rows = frame(app, theme(process.env, false), columns(), 24);
    console.log(rows.map(line => line.replace('\x00', '').trimEnd()).join('\n'));
    return;
  }
  const liveScope = !options.demo && options.client?.circleId
    ? { network: options.network || options.client.network || 'devnet', circleId: options.client.circleId, owner: options.client.signer?.address || '' }
    : null;
  const syncPolicy = liveScope ? loadChatSyncPolicy(liveScope) : null;
  const initialMode = syncPolicy?.mode || (isEphemeralChat() ? 'memory-only' : 'device');
  const app = options.demo ? preview(options) : createWorkspace({
    ...options,
    circleId: options.client?.circleId || '',
    activeAgent: loadActiveAgent(options.client?.circleId),
    privacyClass: options.privacyClass || options.client?.privacyClass || '',
    primary: options.client.primaryOctraWalletMeta?.(),
    feed: initialMode === 'device' ? loadChatHistory(options.client?.circleId) : []
  });
  if (!options.demo && initialMode === 'memory-only') app.ephemeralChat = true;
  const release = holdScreen();
  try { return await runScreen(app, options); }
  finally { release(); }
}

async function runScreen(app, options) {
  const { stdin, stdout } = process;
  const t = screenTheme(), paint = createPainter(stdout, t);
  const height = () => Math.max(1, stdout.rows || 24);
  app.mouse = process.env.OCTRA_MOUSE !== '0';
  let suspended = true, finished = false, working = false;
  let toastTimer, dialogTimer, progress, poll, leave;
  let done;
  const closed = new Promise(resolve => { done = resolve; });
  function draw(force = false) {
    if (suspended || finished) return;
    const w = columns(), h = height();
    paint(frame(app, t, w, h), w, h, force);
    clearTimeout(progress);
    if (t.motion && app.busy && !app.dialog) {
      progress = setTimeout(() => { app.spin++; draw(); }, 100);
    }
  }
  const redraw = () => {
    if (app.dialog?.review) app.dialog.scroll = 0;
    draw(true);
  };
  function start() {
    if (finished || !suspended) return;
    suspended = false;
    leave = enterScreen(onKey, { clicks: true, mouse: app.mouse });
    redraw();
  }
  function stop() {
    if (suspended) return;
    suspended = true;
    clearTimeout(progress);
    leave?.();
  }
  function quit() {
    if (finished) return;
    finished = true;
    clearTimeout(toastTimer);
    clearInterval(poll);
    app.chatSync?.stop?.();
    if (app.dialog) closeDialog(cancelled);
    for (const run of app.runs.values()) run.abort();
    app.input = field();
    app.history = []; app.feed = [];
    stop();
    done();
  }
  async function subprocess(fn) {
    stop();
    try { return await externalTerminal(fn); }
    finally { start(); }
  }
  function notify(text, err = false) {
    if (finished) return;
    clearTimeout(toastTimer);
    app.toast = { text, err };
    toastTimer = setTimeout(() => { app.toast = null; draw(); }, err ? 6000 : 3400);
    draw();
  }
  function feed(kind, text, meta = null) {
    app.feed.push({ kind, text: clean(text, true), ts: new Date().toISOString(), ...(meta && typeof meta === 'object' ? meta : {}) });
    if (app.feed.length > 500) app.feed.shift();
    if (app.tab === 'home' && app.scroll > 0) app.newLines = true;
    const syncMode = app.chatSyncStatus?.mode || (app.ephemeralChat ? 'memory-only' : 'device');
    if (!app.demo && syncMode === 'device' && !app.ephemeralChat && options.client?.circleId) saveChatHistory(options.client.circleId, app.feed);
  }
  function clearFeed() {
    resetInput();
    app.history = [];
    app.feed = [];
    app.newLines = false;
    app.scroll = 0;
    app.showOverview = true;
    if (!app.demo && options.client?.circleId) clearChatHistory(options.client.circleId);
  }
  function busy(label) { app.busy = label; draw(); }
  function open(tab, id) {
    app.tab = tab;
    app.scroll = 0;
    app.toast = null;
    if (tab === 'handoffs' && id == null && app.focusHandoff != null) id = app.focusHandoff;
    if (tab === 'agents' && id == null) {
      if (app.runs.size === 1) id = app.runs.keys().next().value;
      else if (app.cursor[tab] == null && app.activeAgent) id = app.activeAgent;
    }
    if (id != null) app.cursor[tab] = Math.max(0, sectionItems(app, tab).findIndex(o => itemId(tab, o) === id));
    draw();
    actions.loadDetail();
  }

  function dialog(spec) {
    if (finished) return Promise.reject(cancelled);
    return new Promise((resolve, reject) => {
      app.dialog = { index: 0, scroll: 0, ...spec, resolve, reject };
      if (spec.timeout) dialogTimer = setTimeout(() => closeDialog(null), spec.timeout);
      draw();
    });
  }
  function closeDialog(value) {
    const d = app.dialog;
    if (!d) return;
    clearTimeout(dialogTimer);
    app.dialog = null;
    d.field = null;
    d.fields = null;
    d.messages = null;
    d.description = '';
    if (value === cancelled) d.reject(cancelled);
    else d.resolve(value);
    setImmediate(() => { if (!app.dialog) draw(); });
  }
  const pick = (title, options, description = '', initial = 0, layout = {}) =>
    dialog({ type: 'pick', title, options: options.filter(Boolean), description, index: initial, ...layout });
  const ask = (title, hint = '', opts = {}) =>
    dialog({ type: 'input', title, hint, ...opts, field: field(opts.value || '') });
  const info = (title, description = '', fields = [], timeout = 0) =>
    dialog({ type: 'info', title, description, fields, timeout });
  const confirm = (title, fields, label, description = '', opts = null) => dialog({
    type: 'confirm', title, fields, description, review: opts?.review ?? true,
    options: [
      { value: false, label: 'cancel' },
      ...(opts?.rejectLabel ? [{ value: 'reject', label: opts.rejectLabel, danger: true }] : []),
      ...(opts?.queueLabel ? [{ value: 'queue', label: opts.queueLabel }] : []),
      { value: true, label, danger: !opts?.queueLabel }
    ]
  });

  const previewChat = choice => dialog({ type: 'info', ...chatPreview(app, choice) });
  const actions = createActions(app, { ...options, draw, open, notify, feed, previewChat, clearFeed, busy, quit, pick, ask, info, confirm, subprocess, restoreInput: resetInput });
  function dialogKey(key) {
    const d = app.dialog;
    const items = dialogItems(app, d), name = key.name;
    if (name === 'esc') return closeDialog(d.type === 'info' ? null : cancelled);
    if (name === 'enter') {
      if (d.type === 'info') return closeDialog(null);
      if (d.type === 'input') {
        const value = d.mask || d.exact ? d.field.text : d.field.text.trim();
        d.scroll = 0;
        if (!value && !d.optional) d.error = 'a value is required';
        else if (d.validate && d.validate(value)) d.error = d.validate(value);
        else return closeDialog(value);
      } else if (items[d.index]) {
        if (d.review && d.index !== 0 && items[d.index].value !== 'reject' && d.scroll < d.maxScroll) {
          d.scroll = Math.min(d.maxScroll, d.scroll + Math.max(1, d.pageSize - 1));
          return draw();
        }
        const item = items[d.index];
        return closeDialog(d.type === 'find' ? item : item.value);
      }
    } else if (d.multiline && d.field && ['up', 'down', 'linefeed'].includes(name)) {
      edit(d.field, name === 'linefeed' ? { text: '\n' } : key);
      d.error = '';
    } else if (items.length && (['tab', 'backtab'].includes(name) ||
        (!d.field && ['left', 'right'].includes(name)) ||
        (d.type !== 'confirm' && (['up', 'down', 'wheelup', 'wheeldown'].includes(name) || (!d.field && ['j', 'k'].includes(key.text)))))) {
      const backwards = ['up', 'left', 'backtab', 'wheelup'].includes(name) || key.text === 'k';
      d.index = rotate(d.index, backwards ? -1 : 1, items.length);
      if (d.type !== 'confirm' || d.pageSize < 2) d.scroll = 0;
    } else if (['pageup', 'pagedown'].includes(name) && !d.maxScroll && ['pick', 'find'].includes(d.type)) {
      d.index = Math.max(0, Math.min(items.length - 1, d.index + (name === 'pageup' ? -5 : 5)));
    } else if (['up', 'down', 'pageup', 'pagedown', 'wheelup', 'wheeldown', 'agentprev', 'agentnext'].includes(name)) {
      const isUp = name.endsWith('up') || name === 'agentprev';
      const step = name.startsWith('page')
        ? Math.max(1, Math.min(d.pageSize || 1, Math.floor(height() / 3)))
        : (name.startsWith('wheel') || name.startsWith('agent')) ? 3 : 1;
      d.scroll = Math.max(0, Math.min(d.maxScroll || 0, d.scroll + (isUp ? -step : step)));
    } else if (d.field) {
      if (key.name === 'paste' && !d.multiline && /[\r\n]/.test(key.text)) {
        key.text = key.text.replace(/\r?\n$/, '');
        if (/[\r\n]/.test(key.text)) { d.error = 'paste one line at a time'; draw(); return; }
      }
      if (edit(d.field, key)) { d.index = 0; d.error = ''; d.scroll = 0; }
    }
    draw();
  }

  async function task(fn) {
    if (working || finished) return;
    working = true;
    try { await fn(); }
    catch (err) {
      if (err !== cancelled && !finished) {
        const text = clean(err?.message || err);
        if (app.tab === 'home') feed('error', text);
        notify(text, true);
      }
    } finally {
      working = false;
      app.busy = '';
      draw();
    }
  }
  async function find() {
    const item = await dialog({ type: 'find', field: field(), title: 'find or run', hint: 'name, section or command' });
    if (item.tab) return open(item.tab, item.id);
    await actions.submit(item.label);
  }
  function resetMatch() {
    app.historyPos = -1;
    app.match = app.input.text === '@'
      ? Math.max(0, jumpList(app).findIndex(item => item.agent === app.activeAgent))
      : 0;
  }
  function resetInput(text = '') {
    app.input = field(text);
    app.draft = '';
    resetMatch();
  }
  function remember(line) {
    if (/^(\/(?:secret|wallet import|sign)\b|sign\b|.*(?:password|private[-_ ]?key|secret|token)\s*[:=])/i.test(line)) return;
    let stored = line;
    const tag = line.match(/^@\S+(?:\s+([\s\S]+))?$/);
    if (tag) {
      if (!tag[1] || !tag[1].trim()) return;
      stored = tag[1].trim();
    }
    if (app.history.at(-1) !== stored) app.history.push(stored);
    if (app.history.length > 50) app.history.shift();
  }
  function homeKey(key) {
    const { name } = key;
    const items = jumpList(app);
    const choice = items[app.match];
    if (name === 'zoom') {
      app.showOverview = !app.showOverview;
      app.scroll = 0;
    } else if (name === 'context') {
      return task(() => previewChat(choice));
    } else if (name === 'newchat') {
      return task(() => actions.submit('/new'));
    } else if (name === 'esc') {
      if (app.input.text) resetInput();
      else if (app.scroll > 0) app.scroll = 0;
      else if (app.feed.length || !app.showOverview) app.showOverview = !app.showOverview;
    } else if (name === 'agentprev' || name === 'agentnext') {
      actions.cycleAgent(name === 'agentprev' ? -1 : 1);
    } else if (name === 'tab' && choice) {
      resetInput(choice.label + (choice.agent || ['agent', 'local', 'model', 'send', 'receive', 'history', 'cron', 'dir'].includes(choice.cmd) ? ' ' : ''));
    } else if (name === 'enter') {
      const line = (choice?.label || app.input.text).trim();
      resetInput();
      if (!line) {
        if (!app.showOverview && typeof actions.homeChatAction === 'function') {
          task(() => actions.homeChatAction());
        } else {
          const focus = nextAction(app);
          open(focus.tab, itemId(focus.tab, focus.item));
          if (focus.create) task(() => actions.newItem(focus.tab));
        }
      } else {
        remember(line);
        task(() => actions.submit(line));
      }
    } else if (items.length && ['wheelup', 'wheeldown', 'pageup', 'pagedown'].includes(name)) {
      const step = name.startsWith('wheel') ? 1 : 5;
      app.match = Math.max(0, Math.min(items.length - 1, app.match + (name.endsWith('up') ? -step : step)));
    } else if (name === 'up' || name === 'down') {
      if (items.length) app.match = rotate(app.match, name === 'up' ? -1 : 1, items.length);
      else if (!app.input.text && (!app.history.length || !app.feed.length || app.showOverview)) {
        actions.cycleAgent(name === 'up' ? -1 : 1);
      } else if (app.history.length) {
        if (app.historyPos === -1) app.draft = app.input.text;
        app.historyPos = Math.min(app.history.length - 1, Math.max(-1, app.historyPos + (name === 'up' ? 1 : -1)));
        app.input = field(app.historyPos < 0 ? app.draft : app.history.at(-1 - app.historyPos));
      }
    } else if (!app.input.text && ['left', 'right'].includes(name)) {
      open(sections[rotate(0, name === 'right' ? 1 : -1, sections.length)]);
    } else if (name === 'tab' || name === 'backtab') {
      open(name === 'backtab' ? sections.at(-1) : sections[1]);
    } else if (!app.input.text && key.text === '?') task(() => actions.submit('/help'));
    else if (name === 'pageup' || name === 'pagedown' || name === 'wheelup' || name === 'wheeldown') {
      const step = name.startsWith('wheel') ? 3 : Math.max(1, (app.pageSize || 2) - 1);
      app.scroll = Math.max(0, Math.min(app.maxScroll || 0, app.scroll + (name.endsWith('up') ? step : -step)));
      if (name.endsWith('up') && app.scroll >= Math.max(0, (app.maxScroll || 0) - 2) && app.chatSyncStatus?.has_older_pages) {
        app.chatSync?.loadOlderPage?.().catch(() => {});
      }
    } else {
      app.chatSync?.noteActivity?.();
      if (key.name === 'paste') key.text = clean(key.text).trim();
      if (edit(app.input, key)) resetMatch();
    }
    draw();
  }

  function browseKey(key) {
    const tab = app.tab;
    const { name, text } = key;
    if (name === 'esc') return open('home');
    if (['tab', 'right', 'left', 'backtab'].includes(name)) {
      const by = ['tab', 'right'].includes(name) ? 1 : -1;
      return open(sections[rotate(sections.indexOf(tab), by, sections.length)]);
    }
    const command = name === 'paste' ? clean(text).trim() : text;
    if (command?.startsWith('/') || command?.startsWith('@')) {
      resetInput(command);
      return open('home');
    }
    if (name === 'paste') return;
    if (text === 'q') return quit();
    if (text === 'a') {
      const requests = relatedRequests(app);
      if (requests.length) open('approvals', requests[0].id);
      return;
    }
    if (text === 'r') return task(() => actions.refresh(true));
    if (text === '?') return task(() => actions.submit('/help'));
    if (app.loading && (text === 'n' || (name === 'enter' && !current(app)))) return;
    if (text === 'n' && newActions[tab] && !app.errors[tab]) return task(() => actions.newItem(tab));
    if (name === 'enter') return task(() => app.errors[tab] ? actions.refresh(true) :
      current(app) ? actions.activate() : newActions[tab] && actions.newItem(tab));
    if (['pageup', 'pagedown', 'wheelup', 'wheeldown', 'agentprev', 'agentnext'].includes(name)) {
      const isUp = name.endsWith('up') || name === 'agentprev';
      const step = name.startsWith('page')
        ? Math.max(1, Math.min(app.pageSize || 1, Math.floor(height() / 2)))
        : 3;
      app.scroll = Math.max(0, Math.min(app.maxScroll || 0, app.scroll + (isUp ? -step : step)));
    } else {
      const hasAdd = Boolean(newActions[tab] && !app.errors[tab] && !app.loading && sectionItems(app, tab).length > 0);
      const len = sectionItems(app, tab).length + (hasAdd ? 1 : 0);
      const idx = app.cursor[tab] || 0;
      if (name === 'home') app.cursor[tab] = 0;
      else if (name === 'end') app.cursor[tab] = Math.max(0, len - 1);
      else if (name === 'up' || text === 'k') app.cursor[tab] = rotate(idx, -1, len);
      else if (name === 'down' || text === 'j') app.cursor[tab] = rotate(idx, 1, len);
      else return;
      app.scroll = 0;
      actions.loadDetail();
    }
    draw();
  }
  function click({ x, y }) {
    const hit = app.targets.find(box => box.y === y && x >= box.x && x < box.x + box.length);
    if (!hit) return;
    if (hit.tab) {
      if (hit.tab === 'home') app.showOverview = true;
      return open(hit.tab, hit.id);
    }
    if (app.tab !== 'home') return;
    if (hit.find) return task(find);
    if (hit.help) return task(() => actions.submit('/help'));
    if (hit.zoom) return homeKey({ name: 'zoom' });
    if (hit.preview) return homeKey({ name: 'context' });
    if (hit.option != null && jumpList(app)[hit.option]) {
      app.match = hit.option;
      return homeKey({ name: 'tab' });
    } else if (hit.agent) {
      if (app.input.text.startsWith('@')) {
        const option = jumpList(app).findIndex(o => o.agent === hit.agent);
        if (option < 0) return notify('edit the @name to change this recipient');
        app.match = option;
        return homeKey({ name: 'tab' });
      }
      return task(() => actions.setDefault(hit.agent));
    } else if (hit.insert) {
      if (app.input.text) return notify('clear the draft with esc first');
      resetInput(hit.insert);
    }
    draw();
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
    if (key.name === 'click') {
      if (!app.dialog && !working) click(key);
      return;
    }
    if (app.dialog) return dialogKey(key);
    if (working) return;
    app.toast = null;
    if (key.name === 'find') return task(find);
    if (key.name === 'text' && /^[1-7]$/.test(key.text) && (app.tab !== 'home' || !app.input.text)) {
      if (key.text === '1') app.showOverview = true;
      return open(sections[Number(key.text) - 1]);
    }
    if (app.tab === 'home') homeKey(key);
    else browseKey(key);
  }

  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'];
  try {
    for (const sig of signals) process.on(sig, quit);
    stdin.once('end', quit);
    stdout.on('resize', redraw);
    start();
    if (!app.demo) {
      if (options.client?.circleId && options.client?.slotKey) {
        let olderLoading = false;
        const sync = createChatSyncEngine({
          contextMessages: 20,
          client: options.client,
          network: options.network || options.client.network || 'devnet',
          labelFor: id => agentName(id, app.customAgents),
          onNotify: (msg, err) => notify(msg, err),
          onUpdate: (ev) => {
            if (finished) return;
            app.chatSyncStatus = ev.status;
            if (ev.externalMode || ev.externalClear) {
              app.chatGen = (app.chatGen || 0) + 1;
              app.ephemeralChat = ev.status.mode === 'memory-only';
              app.feed = ev.externalMode === 'device' && !ev.externalClear ? loadChatHistory(options.client.circleId) : [];
              app.history = [];
              app.historyPos = -1;
              app.draft = '';
              app.contextUsage.clear();
              app.focusHandoff = null;
              app.scroll = 0;
              notify(ev.externalClear ? 'chat cleared on this device' : 'chat sync turned off in another terminal');
            } else if (ev.resetApplied) {
              app.chatGen = (app.chatGen || 0) + 1;
              app.focusHandoff = null;
              app.contextUsage.clear();
              app.feed = sync.getVisibleFeedEntries();
              app.scroll = 0;
              notify('cross-device reset applied from circle. earlier messages are out of context.');
            } else if (ev.prepended?.length || ev.arrived?.length) {
              app.feed = mergeSyncedFeed(app.feed, sync.getVisibleFeedEntries());
              if (app.tab === 'home' && app.scroll > 0) app.newLines = true;
            }
            draw();
          }
        });
        const origLoadOlder = sync.loadOlderPage;
        sync.loadOlderPage = async () => {
          if (olderLoading) return { ok: false, messages: [] };
          olderLoading = true;
          try { return await origLoadOlder(); }
          finally { olderLoading = false; }
        };
        app.chatSync = sync;
        app.chatSyncStatus = sync.getStatus();
        if (app.chatSyncStatus.mode === 'sync') {
          app.feed = sync.getVisibleFeedEntries();
          draw();
        }
        sync.start();
      }
      actions.refresh(false).catch(err => notify(err.message, true));
      syncOctraDocs({ rpcUrl: options.client?.rpcUrl || '' }).catch(() => {});
      poll = setInterval(() => {
        if (!working && !app.loading && !suspended) actions.poll();
      }, 3000);
    }
    await closed;
  } finally {
    quit();
    for (const sig of signals) process.off(sig, quit);
    stdin.off('end', quit);
    stdout.off('resize', redraw);
  }
}
