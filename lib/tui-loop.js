import { errorMessage } from './errors.js';
import { isPresent, option } from './ui-helpers.js';
import {
  commands,
  jumpList,
  nextAction,
  itemId,
  sections,
  relatedRequests,
  current,
  creation,
  sectionItems
} from './workspace.js';
import { field, clean, edit, editLine, inputValue, reviewNext } from './terminal.js';
import { setImmediate } from 'node:timers';
import { clamp } from './screen-layout.js';
import { dialogItems } from './views.js';
import { chatPreview } from './chat.js';
const DESTRUCTIVE_SLASH = new Set(['lock', 'quit', 'clear', 'new', 'reset', 'reset-devices']);
export function mergeSyncedFeed(feed, ordered) {
  const position = new Map(ordered.map((m, i) => [m.id, i]));
  const existing = new Map(feed.filter(m => m.id).map(m => [m.id, m]));
  const result = [];
  let next = 0;
  const through = end => {
    for (; next <= end; next++) result.push(existing.get(ordered[next].id) || ordered[next]);
  };
  for (const row of feed) position.has(row.id) ? through(position.get(row.id)) : result.push(row);
  return (through(ordered.length - 1), result);
}
export function keyboard(app, actions, { open, draw, notify, task, dialog, previewChat, quit, height, copyAddress }) {
  async function find() {
    const f = field();
    const item = await dialog({ type: 'find', field: f, title: 'find or run', hint: 'name, section or command' });
    if (!item) return;
    if (item.tab) return open(item.tab, item.id);
    if (DESTRUCTIVE_SLASH.has(item.cmd) && f.text.trim().toLowerCase() !== item.label)
      return notify('type ' + item.label + ' to confirm', true);
    return actions.submit(item.label);
  }
  function resetMatch() {
    app.historyPos = -1;
    app.match = Math.max(0, app.input.text === '@' ? jumpList(app).findIndex(x => x.agent === app.activeAgent) : 0);
  }
  const resetInput = (text = '') => (Object.assign(app, { input: field(text), draft: '' }), resetMatch());
  function remember(line) {
    if (/^(\/(?:secret|wallet import|sign)\b|sign\b|.*(?:password|private[-_ ]?key|secret|token)\s*[:=])/i.test(line)) return;
    const tag = line.match(/^@\S+(?:\s+([\s\S]+))?$/);
    const stored = tag ? tag[1]?.trim() : line;
    if (!stored) return;
    if (app.history.at(-1) !== stored) app.history.push(stored);
    if (app.history.length > 50) app.history.shift();
  }
  const submit = line => task(() => actions.submit(line));
  function homeKey(key) {
    const { name } = key,
      [direction, items] = [name.endsWith('up') ? -1 : 1, jumpList(app)],
      choice = items[app.match];
    if (name === 'zoom') Object.assign(app, { showOverview: !app.showOverview, scroll: 0 });
    else if (name === 'context') return task(() => previewChat(choice));
    else if (name === 'newchat') return submit('/new');
    else if (name === 'esc') {
      if (app.input.text) resetInput();
      else if (app.scroll > 0) app.scroll = 0;
      else if (app.feed.length || !app.showOverview) app.showOverview = !app.showOverview;
    } else if (name === 'agentprev' || name === 'agentnext') actions.cycleAgent(name === 'agentprev' ? -1 : 1);
    else if (name === 'tab' && choice) {
      const withArgs = ['agent', 'local', 'model', 'send', 'receive', 'history', 'cron', 'dir'];
      resetInput(choice.label + (choice.agent || withArgs.includes(choice.cmd) ? ' ' : ''));
    } else if (name === 'enter') {
      const typed = app.input.text.trim();
      const head = typed.split(/\s+/)[0].toLowerCase();
      if (head === '/q') {
        notify('type /quit to confirm', true);
        draw();
        return;
      }
      if (typed.startsWith('/')) {
        const hit =
          choice && !choice.agent
            ? choice
            : commands.find(c => DESTRUCTIVE_SLASH.has(c.cmd) && c.label.startsWith(head) && c.label !== head);
        if (hit && DESTRUCTIVE_SLASH.has(hit.cmd) && hit.label !== head) {
          notify('type ' + hit.label + ' to confirm', true);
          draw();
          return;
        }
      }
      const line = (choice?.label || app.input.text).trim();
      resetInput();
      if (line) {
        remember(line);
        submit(line);
      } else if (!app.showOverview && actions.homeChatAction) task(actions.homeChatAction);
      else {
        const { tab, item, create } = nextAction(app);
        open(tab, itemId(tab, item));
        if (create) task(() => actions.newItem(tab));
      }
    } else if (items.length && isPageKey(name))
      app.match = clamp(app.match + direction * (name.startsWith('wheel') ? 1 : 5), 0, items.length - 1);
    else if (name === 'up' || name === 'down') {
      if (items.length) app.match = rotate(app.match, direction, items.length);
      else if (!app.input.text && (!app.history.length || !app.feed.length || app.showOverview)) actions.cycleAgent(direction);
      else if (app.history.length) {
        if (app.historyPos === -1) app.draft = app.input.text;
        app.historyPos = clamp(app.historyPos - direction, -1, app.history.length - 1);
        app.input = field(app.historyPos < 0 ? app.draft : app.history.at(-1 - app.historyPos));
      }
    } else if (!app.input.text && ['left', 'right'].includes(name))
      open(sections[rotate(0, name === 'right' ? 1 : -1, sections.length)]);
    else if (name === 'tab' || name === 'backtab') open(name === 'backtab' ? sections.at(-1) : sections[1]);
    else if (!app.input.text && key.text === '?') submit('/help');
    else if (isPageKey(name)) {
      const step = name.startsWith('wheel') ? 3 : Math.max(1, (app.pageSize || 2) - 1);
      app.scroll = clamp(app.scroll - direction * step, 0, app.maxScroll || 0);
      if (name.endsWith('up') && app.scroll >= Math.max(0, (app.maxScroll || 0) - 2) && app.chatSyncStatus?.has_older_pages)
        app.chatSync?.loadOlderPage?.().catch(err => notify(clean(errorMessage(err)), true));
    } else {
      app.chatSync?.noteActivity?.();
      if (key.name === 'paste') key.text = clean(key.text).trim();
      if (edit(app.input, key)) resetMatch();
    }
    draw();
  }
  function browseKey({ name, text }) {
    const tab = app.tab;
    if (name === 'esc') return open('home');
    if (['tab', 'right', 'left', 'backtab'].includes(name))
      return open(sections[rotate(sections.indexOf(tab), ['tab', 'right'].includes(name) ? 1 : -1, sections.length)]);
    const command = name === 'paste' ? clean(text).trim() : text;
    if (command?.startsWith('/') || command?.startsWith('@')) return (resetInput(command), open('home'));
    if (name === 'paste') return;
    if (text === 'q') return quit();
    if (text === 'a') {
      const [request] = relatedRequests(app);
      return request && open('approvals', request.id);
    }
    if (text === 'r' || (name === 'enter' && app.errors[tab] && !app.loading)) return task(() => actions.refresh(true));
    if (text === '?') return submit('/help');
    if (name === 'enter' && current(app) && !app.errors[tab]) return task(actions.activate);
    if (name === 'enter' || text === 'n') return creation(app) && task(() => actions.newItem(tab));
    if (isPageKey(name)) scrollByKey(app, name, height() / 2);
    else {
      const count = sectionItems(app, tab).length,
        [len, idx] = [count + Number(Boolean(count && creation(app))), app.cursor[tab] || 0];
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
    if (hit.upgradeCta) return submit('/backup');
    if (hit.copyAddr) return copyAddress?.();
    if (hit.tab) return (hit.tab === 'home' && (app.showOverview = true), open(hit.tab, hit.id));
    if (app.tab !== 'home') return;
    if (hit.find) return task(find);
    if (hit.help) return submit('/help');
    if (hit.zoom) return homeKey({ name: 'zoom' });
    if (hit.preview) return homeKey({ name: 'context' });
    if (hit.agent && !app.input.text.startsWith('@')) return task(() => actions.setDefault(hit.agent));
    const items = jumpList(app),
      option = hit.agent ? items.findIndex(o => o.agent === hit.agent) : hit.option;
    if (hit.agent && option < 0) return notify('edit the @name to change this recipient');
    if (isPresent(option) && items[option]) return ((app.match = option), homeKey({ name: 'tab' }));
    if (hit.insert) {
      if (app.input.text) return notify('clear the draft with esc first');
      resetInput(hit.insert);
    }
    draw();
  }
  return { find, resetInput, homeKey, browseKey, click };
}
export const rotate = (index, by, size) => (size ? (index + by + size) % size : 0);
export const isPageKey = name => ['pageup', 'pagedown', 'wheelup', 'wheeldown', 'agentprev', 'agentnext'].includes(name);
export function scrollByKey(target, name, pageLimit) {
  const up = name.endsWith('up') || name === 'agentprev';
  const page = Math.max(1, Math.min(target.pageSize || 1, Math.floor(pageLimit)));
  const step = name.startsWith('page') ? page : ['up', 'down'].includes(name) ? 1 : 3;
  target.scroll = clamp(target.scroll + (up ? -step : step), 0, target.maxScroll || 0);
}
export const cancelled = Symbol('cancelled');
export function dialogs(app, draw, height, isFinished) {
  let dialogTimer;
  function dialog(spec) {
    if (isFinished()) return Promise.reject(cancelled);
    return new Promise((resolve, reject) => {
      clearTimeout(dialogTimer);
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
    Object.assign(d, { field: null, fields: null, messages: null, description: '' });
    if (value === cancelled) d.reject(cancelled);
    else d.resolve(value);
    setImmediate(() => !app.dialog && draw());
  }
  const pick = (title, options, description = '', initial = 0, layout = {}) =>
    dialog({ type: 'pick', title, options: options.filter(Boolean), description, index: initial, ...layout });
  const ask = (title, hint = '', opts = {}) => dialog({ type: 'input', title, hint, ...opts, field: field(opts.value || '') });
  const info = (title, description = '', fields = [], timeout = 0, layout = {}) =>
    dialog({ type: 'info', title, description, fields, timeout, ...layout });
  const confirm = (title, fields, label, description = '', { review = true, rejectLabel, queueLabel } = {}) => {
    const options = [
      option(false, 'cancel'),
      rejectLabel && option('reject', rejectLabel, '', true),
      queueLabel && option('queue', queueLabel),
      option(true, label, '', !queueLabel)
    ].filter(Boolean);
    return dialog({ type: 'confirm', title, fields, description, review, options });
  };
  const previewChat = choice => dialog({ type: 'info', ...chatPreview(app, choice) });
  function dialogKey(key) {
    const d = app.dialog;
    const items = dialogItems(app, d);
    const { name, text } = key;
    const move = ['tab', 'backtab'].includes(name) || (!d.field && ['left', 'right'].includes(name));
    const browse = ['up', 'down', 'wheelup', 'wheeldown'].includes(name) || (!d.field && ['j', 'k'].includes(text));
    if (name === 'esc') return closeDialog(d.type === 'info' ? null : cancelled);
    if (name === 'enter') {
      if (d.type === 'info') return closeDialog(null);
      if (d.type === 'input') {
        const { value, error } = inputValue(d.field, d);
        Object.assign(d, { scroll: 0, error });
        if (!error) return closeDialog(value);
      } else if (items[d.index]) {
        const item = items[d.index];
        if (reviewNext(d, d.review && d.index !== 0 && item.value !== 'reject')) return draw();
        return closeDialog(d.type === 'find' ? item : item.value);
      }
    } else if (d.multiline && d.field && ['up', 'down', 'linefeed'].includes(name)) {
      edit(d.field, name === 'linefeed' ? { text: '\n' } : key);
      d.error = '';
    } else if (items.length && (move || (d.type !== 'confirm' && browse))) {
      const backwards = ['up', 'left', 'backtab', 'wheelup'].includes(name) || key.text === 'k';
      d.index = rotate(d.index, backwards ? -1 : 1, items.length);
      if (d.type !== 'confirm' || d.pageSize < 2) d.scroll = 0;
    } else if (['pageup', 'pagedown'].includes(name) && !d.maxScroll && ['pick', 'find'].includes(d.type))
      d.index = clamp(d.index + (name === 'pageup' ? -5 : 5), 0, items.length - 1);
    else if (isPageKey(name) || name === 'up' || name === 'down') scrollByKey(d, name, height() / 3);
    else if (d.field) {
      const error = editLine(d.field, key, d.multiline);
      if (error !== null) d.error = error;
      if (error === '') d.index = d.scroll = 0;
    }
    draw();
  }
  return { dialog, closeDialog, dialogKey, ask, pick, confirm, info, previewChat };
}
