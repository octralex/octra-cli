import { center, clean, CURSOR, fit, inputLine, inputRows, pad, space, width, wrap } from './terminal.mjs';
import { mcpToolCount } from './mcp.mjs';
import { brand, short, spinner } from './portal.mjs';
import {
  agentName, agentState, balance, chainName, connected, current, describe, findItems, handle, handoffStatus,
  jumpList, newActions, nextAction, openWork, pending, policies, promptRoute, proposalTitle, readyAgents, relatedRequests, reviewFields, sections, tokenAmount
} from './workspace.mjs';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(x, hi));
const blank = n => Array(Math.max(0, n)).fill('');
function pair(t, left, right, w, gap = 2) {
  if (!right || width(right) + gap + 4 > w) return t.clip(left, w);
  return pad(t.clip(left, w - width(right) - gap), w - width(right)) + right;
}
function keys(t, w, entries) {
  let line = '';
  for (const [key, label] of entries.filter(Boolean)) {
    const bit = t.sky(key) + ' ' + t.muted(label);
    if (width(line) + (line ? 3 : 0) + width(bit) <= w) line += (line ? '   ' : '') + bit;
  }
  return line;
}
function frameHeading(t, title, right, w) {
  const label = t.iris(t.small) + ' ' + t.title(clean(title));
  const count = right ? ' ' + t.muted(clean(right)) : '';
  return fit(label + ' ' + t.rule(w - width(label) - width(count) - 1) + count, w);
}

function stateMark(t, a, working = false) {
  if (working) return t.gold(t.half);
  if (a.checking) return t.muted(t.dot);
  if (connected(a)) return t.mint(t.mark);
  return a.installed ? t.gold(t.half) : t.muted(t.star);
}

function agentBadge(app, t, a) {
  if (app.runs.has(a.id)) return t.gold('working');
  if (a.checking) return t.muted('checking');
  if (!a.installed) return t.muted('install');
  if (!a.authenticated) return t.gold('sign in');
  if (!a.wired) return t.gold('connect');
  return app.activeAgent === a.id ? t.gold('default') : t.mint('ready');
}

function header(app, t, w, h) {
  const network = clean(app.network);
  const tag = network ? (t.depth ? t.badge(' ' + network + ' ') : '[' + network + ']') : '';
  const label = clean(app.workspace || app.status?.info?.name || app.status?.handle);
  const id = app.status?.circle_id;
  const epoch = app.status?.meta?.key_epoch;
  const privacy = !app.demo && app.privacyClass ? clean(app.privacyClass) : '';
  const money = app.status?.balance != null ? t.mint(clean(app.status.balance) + ' OCT') : '';
  const ttl = app.session?.ttl_remaining_sec;
  const session = app.demo ? t.title(w >= 62 ? 'offline preview' : 'preview') :
    app.session ? t.muted(ttl == null ? 'unlocked' : Math.ceil(ttl / 60) + 'm') :
      app.errors.approvals ? t.gold('locked') : '';
  const activeId = app.activeAgent || (app.localModel ? 'local' : app.computeModel ? 'onchain' : '');
  const activeLabel = activeId === 'onchain' ? '@onchain'
    : activeId === 'local' ? 'local' + (app.localModel?.label ? ' ' + t.dot + ' ' + clean(app.localModel.label) : '')
    : activeId ? agentName(activeId) : '';
  const route = activeLabel
    ? (app.runs.has(activeId) ? t.gold(t.half + ' ' + activeLabel) : t.title(t.arrow + ' ' + activeLabel))
    : '';
  const name = t.title(t.clip(label, w >= 120 ? 26 : 16));
  const circle = app.demo ? '' : id ? t.muted(short(id, 8, 5, t.more)) : '';
  const ep = app.demo || epoch == null ? '' : t.muted('ep' + clean(epoch));
  const priv = privacy ? t.muted(privacy) : '';
  const join = values => values.filter(Boolean).join('  ');
  const left = [
    join([brand(t), tag, name, circle, priv, ep]),
    join([brand(t), tag, name, circle, ep]),
    join([brand(t), tag, name]), join([brand(t), tag]), brand(t), t.title('octra')
  ];
  const right = [join([money, route, session]), join([money, session]), session || money, ''];
  const chosen = [[0, 0], [1, 0], [2, 0], [2, 1], [3, 1], [3, 2], [4, 2], [5, 2], [5, 3]]
    .find(([a, b]) => width(left[a]) + width(right[b]) <= w - 2) || [5, 3];
  const top = pair(t, left[chosen[0]], right[chosen[1]], w);
  const pendingCount = pending(app).length;
  const nav = (numbers, gap, counts = false) => sections.map((name, i) => {
    const total = name === 'approvals' ? pendingCount :
      counts && !app.loading && !app.errors[name] && name !== 'home' ? (
        name === 'agents' ? (app.agents.filter(connected).length + (app.localModel ? 1 : 0)) + '/' + (app.agents.length + (app.localModel ? 1 : 0)) :
          name === 'handoffs' ? openWork(app).length : app[name].length
      ) : null;
    const suffix = total != null && (name !== 'approvals' || pendingCount) ? ' (' + total + ')' : '';
    const text = (numbers ? (i + 1) + ' ' : '') + name;
    const dense = gap === 1;
    if (app.tab === name) return dense && t.depth ? t.focus(text + suffix) : t.active(text + suffix);
    const label = t.muted(text) + (name === 'approvals' ? t.gold : t.muted)(suffix);
    return dense ? label : ' ' + label + ' ';
  }).join(space(gap === 1 ? 1 : gap - 2));
  let tabs = nav(true, 4, true);
  if (width(tabs) > w) tabs = nav(true, 3);
  if (width(tabs) > w) tabs = nav(true, 2);
  if (width(tabs) > w) tabs = nav(true, 1);
  if (width(tabs) > w) tabs = nav(false, 2);
  if (width(tabs) > w) tabs = nav(false, 1);
  if (width(tabs) > w) {
    const i = sections.indexOf(app.tab), n = sections.length;
    const section = k => t.muted((k + 1) + ' ' + sections[k]);
    tabs = (w >= 43 ? section((i + n - 1) % n) + '  ' : '') +
      t.active((i + 1) + ' ' + app.tab) + (w >= 29 ? '  ' + section((i + 1) % n) : '');
    tabs = pair(t, tabs, t.muted(i + 1 + '/' + n), w);
  }
  return [...(h >= 27 ? [''] : []), top, ...(h >= 26 ? [''] : []), tabs, ...(h >= 12 ? [t.rule(w)] : [])];
}

function bottom(app, t, w) {
  if (app.busy) return fit(spinner(t, app.spin) + ' ' + t.sky(clean(app.busy)), w);
  if (app.toast) return t.clip((app.toast.err ? t.rose('! ') : t.mint(t.tick + ' ')) + clean(app.toast.text), w);
  if (app.tab === 'home') {
    if (app.runs.size && !app.input.text) return pair(t, t.mint(t.mark + ' working  ') +
      [...app.runs.keys()].map(agentName).join(', '), t.muted('6 agents  /  7 approvals'), w);
    if (jumpList(app).length) return keys(t, w, [[t.keys, 'choose'], ['tab', 'complete'], ['enter', app.input.text[0] === '@' ? 'switch' : 'use'], ['esc', 'clear']]);
    const inChat = app.feed.length > 0 && !app.showOverview;
    const canCycle = readyAgents(app).length > 1;
    const hasHist = app.history.length > 0;
    return w < 38 ? keys(t, w, [['tab', 'next'], ['/', 'menu'], ['^c', 'quit']]) :
      keys(t, w, [
        canCycle && (!hasHist ? [t.keys, 'agent'] : [t.tabs, 'agent']),
        hasHist && [t.keys, 'history'],
        ['/send', 'transfer'],
        ['/receive', 'fund'],
        inChat && app.maxScroll > 0 && ['pgup/dn', 'scroll'],
        inChat && ['esc', app.scroll > 0 ? 'latest' : 'overview'],
        !inChat && app.feed.length > 0 && ['esc', 'chat'],
        ['tab', 'views'], ['ctrl+k', 'find'], ['?', 'help']
      ]);
  }
  const action = newActions[app.tab];
  if (app.errors[app.tab]) return keys(t, w, [['r', 'retry'], ['esc', 'home'], ['ctrl+k', 'find']]);
  const onAdd = Boolean(action && !app.loading && app[app.tab].length > 0 && (app.cursor[app.tab] || 0) === app[app.tab].length);
  if (onAdd) return keys(t, w, [['enter', action], [t.keys, 'move'], ['esc', 'home'], ['tab', 'views'], ['q', 'quit']]);
  if (!current(app)) return keys(t, w, [action && ['enter', action], ['esc', 'home'], ['r', 'refresh'], ['ctrl+k', 'find']]);
  if (w < 38) return keys(t, w, [['enter', 'open'], ['esc', 'back'], action && ['n', 'new']]);
  return keys(t, w, [[t.keys, 'move'], ['enter', app.tab === 'approvals' ? 'review' : 'actions'],
    relatedRequests(app).length && ['a', 'approvals'], action && ['n', action], ['esc', 'home'], ['ctrl+k', 'find'], ['tab', 'views'], ['r', 'refresh'],
    app.maxScroll > 0 && ['pgup/dn', 'scroll'], ['q', 'quit']]);
}

function prompt(app, t, w, h) {
  const target = promptRoute(app);
  const prefix = (w >= 32 ? t.title(clean(target)) + ' ' : '') + t.sky(t.arrow) + ' ';
  const active = !app.demo && (app.activeAgent || app.localModel || app.computeModel);
  const canCycle = readyAgents(app).length > 1;
  const switchCue = !canCycle ? '@' : (app.history.length ? t.tabs : t.keys);
  const hint = w < 32 ? 'type / for menu'
    : active
      ? (w < 58 ? '/send, /receive, ' + switchCue + ' agent' : 'ask ' + clean(target) + '  ' + t.dot + '  ' + switchCue + ' switch agent  ' + t.dot + '  /send  /receive')
      : (w < 55 ? '/send, /receive or /local' : 'try /send, /receive, /local or /agents');
  const line = prefix + inputLine(t, app.input, Math.max(1, w - width(prefix)), hint);
  return h < 3 ? [line] : [t.rule(w), line, t.rule(w)];
}

function octraHeroRows(app, t, w) {
  const primary = app.wallets.find(o => o.is_primary) || app.wallets[0];
  const balText = app.status?.balance != null ? clean(app.status.balance) + ' OCT' : 'syncing';
  const balNum = Number(app.status?.balance);
  const lowBal = !app.demo && Number.isFinite(balNum) && balNum < 0.5;
  const addr = primary?.address ? short(primary.address, 10, 6, t.more) : '';
  const circleId = app.status?.circle_id ? short(app.status.circle_id, 10, 6, t.more) : '';
  const priv = app.demo ? 'preview' : (app.privacyClass || '');
  const kv = app.status?.meta?.kv_entries != null ? app.status.meta.kv_entries + ' records' : '';
  const left = [
    t.title('octra'),
    t.mint(balText),
    addr && t.muted(addr)
  ].filter(Boolean).join('  ');
  const right = lowBal
    ? t.gold('/receive to fund')
    : t.sky('/send') + '  ' + t.muted(t.dot) + '  ' + t.sky('/receive') + (w >= 96 ? '  ' + t.muted(t.dot) + '  ' + t.sky('/local') : '');
  const rows = [pair(t, left, right, w)];
  const metaBits = [
    circleId && ('circle ' + circleId),
    priv,
    kv,
    app.network && clean(app.network)
  ].filter(Boolean).join('  ' + t.dot + '  ');
  if (metaBits && w >= 48) {
    const fundCue = lowBal
      ? t.muted('low balance: run /receive for address and funding options')
      : app.network === 'mainnet'
        ? t.muted('/receive to deposit or bridge OCT')
        : t.muted('/receive for devnet address and funding');
    rows.push(pair(t, t.muted(metaBits), w >= 92 ? fundCue : '', w));
  }
  return rows;
}

function latestActions(app, t) {
  const items = [];
  for (const p of app.approvals.slice(0, 3)) {
    const badge = p.status === 'pending' ? t.gold('pending') : p.status === 'executed' ? t.mint('done') : t.muted(p.status);
    items.push(['#' + p.id + ' ' + proposalTitle(p), badge]);
  }
  for (const h of app.handoffs.filter(o => !o.locked).slice(0, 3)) {
    const badge = h.status === 'open' ? t.sky('open') : h.status === 'claimed' ? t.gold('claimed') : t.muted(h.status);
    items.push(['#' + h.hid + ' ' + clean(h.title), badge]);
  }
  for (const n of app.memory.filter(o => !o.locked).slice(0, 2)) {
    items.push([clean(n.title || n.slot), t.muted('r' + (n.rev || 1))]);
  }
  return items;
}

function focusRows(app, t, w, h) {
  const focus = nextAction(app);
  const p = focus.tab === 'approvals' && focus.item;
  const title = t.title(clean(focus.title));
  const action = width(focus.action) > w - 8 ? (p ? 'review' : 'open') : focus.action;
  const quick = t.active('enter') + ' ' + t.bright(action);
  const detail = p ? clean(agentName(p.agent)) + ' ' + t.next + ' ' + clean(proposalTitle(p)) :
    clean(focus.detail);
  const source = p ? [clean(p.wallet), chainName(p.chain).replace(/^octra /, '')].filter(Boolean).join(' ' + t.dot + ' ') : '';
  const summary = t.bright(detail) + (source ? t.muted('  ' + t.dot + '  ' + source) : '');
  const line = title + '   ' + summary;
  if (width(line + quick) + 3 <= w) return [pair(t, line, quick, w)];
  if (width(title + quick) + 2 <= w) return [pair(t, title, quick, w), t.clip(summary, w)];
  if (h <= 2) return [t.clip(quick, w), t.clip(title, w)].slice(0, h);
  return [t.clip(title, w), t.clip(t.bright(detail), w),
    ...(source && h >= 4 ? [t.muted(t.clip(source, w))] : []), t.clip(quick, w)];
}

function homeGroup(app, t, section, w, h) {
  const open = openWork(app);
  const ready = app.agents.filter(connected).length + (app.localModel ? 1 : 0);
  const latest = section === 'latest' ? latestActions(app, t) : [];
  const count = section === 'agents' ? ready + ' ready'
    : section === 'latest' ? (latest.length ? latest.length + ' recent' : 'ready')
    : section === 'handoffs' ? open.length + ' open'
    : app[section].length + ' total';
  const right = app.errors[section] ? 'unavailable' : app.loading ? 'loading' : count;
  const rows = [pair(t, t.title(section), t.muted(right), w), t.rule(w)];
  if (app.errors[section]) return [...rows, t.gold('/refresh to retry')];
  if (section === 'wallets') {
    for (const wallet of app.wallets.slice(0, Math.max(1, h - 3))) {
      const amount = balance(app, wallet);
      const value = amount && width(amount) + 7 <= w ? t.mint(amount) : t.muted(chainName(wallet.chain));
      rows.push(pair(t, (wallet.is_primary ? t.gold(t.small) + ' ' : '  ') + clean(wallet.name), value, w));
    }
    if (!app.wallets.length && !app.loading) rows.push(t.muted('no wallets'));
    if (rows.length < h) rows.push(t.sky('/send  /receive  /balances'));
  } else if (section === 'latest') {
    for (const [label, badge] of latest.slice(0, h - 2)) {
      rows.push(pair(t, clean(label), badge, w));
    }
    if (!latest.length && !app.loading) {
      rows.push(t.muted('no recent actions yet'));
      if (rows.length < h) rows.push(t.sky('/receive to fund OCT'));
      if (rows.length < h) rows.push(t.sky('/send for guided transfer'));
    }
  } else if (section === 'agents') {
    const localMark = app.runs.has('local') ? t.gold(t.half) : app.localModel ? t.mint(t.mark) : t.muted(t.star);
    const localBadge = app.runs.has('local') ? t.gold('working') : app.activeAgent === 'local' ? t.gold('active') : app.localModel ? t.mint('private') : t.muted('/local');
    rows.push(pair(t, localMark + ' ' + (app.activeAgent === 'local' ? t.title('local') : 'local'), localBadge, w));
    for (const a of app.agents.slice(0, Math.max(0, h - 3))) {
      const run = app.runs.has(a.id);
      const nm = app.activeAgent === a.id ? t.title(agentName(a.id)) : agentName(a.id);
      rows.push(pair(t, stateMark(t, a, run) + ' ' + nm, agentBadge(app, t, a), w));
    }
  } else if (section === 'memory') {
    for (const note of app.memory.slice(0, h - 2)) {
      const priv = Array.isArray(note.tags) && note.tags.includes('local-only');
      const lead = note.pinned ? t.gold(t.small) : priv ? t.sky(t.dot) : ' ';
      rows.push(t.clip(lead + ' ' + clean(note.title || note.slot), w));
    }
    if (!app.memory.length && !app.loading) rows.push(t.muted('/memory new'));
  } else {
    const work = app.handoffs.filter(o => !o.locked && ['open', 'claimed'].includes(o.status));
    for (const o of work.slice(0, Math.floor((h - 2) / 2))) {
      rows.push(t.clip('#' + o.hid + '  ' + clean(o.title), w));
      rows.push(t.muted(t.clip(clean(agentName(o.to_agent)) + ' ' + t.dot + ' ' + handoffStatus(o), w)));
    }
    if (!work.length && !app.loading) rows.push(t.muted('no active handoffs'), t.sky('/handoffs new'));
  }
  return rows.slice(0, h);
}

function overview(app, t, w, h) {
  const hero = octraHeroRows(app, t, w);
  const focus = focusRows(app, t, w, Math.max(1, h - hero.length));
  const rows = [...hero, ...(h >= hero.length + focus.length + 2 ? [''] : []), ...focus];
  const issues = Object.keys(app.errors).filter(s => s !== 'approvals');
  if (issues.length && h > rows.length) {
    rows.push(t.gold(t.clip('! ' + issues.join(', ') + ' unavailable. Use /refresh to retry.', w)));
  }
  if (h >= rows.length + 2) rows.unshift('');
  if (w < 54 || h < rows.length + 7) return rows;

  const groups = w >= 142 ? ['wallets', 'latest', 'memory', 'agents'] :
    w >= 89 ? ['wallets', 'latest', 'agents'] : ['wallets', 'latest'];
  const gap = w >= 105 ? 5 : 3;
  const available = Math.min(w, 156);
  const col = Math.floor((available - (groups.length - 1) * gap) / groups.length);
  const widths = groups.map((_, i) => i === groups.length - 1 ? available - i * (col + gap) : col);
  const height = Math.min(8, h - rows.length - 1, Math.max(6, app.wallets.length + 3));
  const tables = groups.map((section, i) => homeGroup(app, t, section, widths[i], height));
  rows.push('');
  for (let y = 0; y < height; y++) {
    rows.push(tables.map((table, i) => pad(table[y] || '', widths[i])).join(space(gap)));
  }
  return rows;
}

export function optionRows(t, items, idx, w, h) {
  if (h < 1) return [];
  if (!items.length) return [t.muted('no matches')];
  const size = Math.min(items.length, h);
  const start = clamp(idx - Math.floor(size / 2), 0, items.length - size);
  return items.slice(start, start + size).map((item, i) => {
    const on = i + start === idx;
    const label = clean(item.label);
    const lead = on ? t.arrow + ' ' + label : '  ' + (item.danger ? t.rose(label) : label);
    const row = s => on ? t.focus(pad(t.clip(s, w), w)) : s;
    const n = w - width(lead) - 2;
    if (w >= 54 && item.hint && width(lead) <= 23) {
      return row(pad(lead, 25) + t.muted(t.clip(clean(item.hint), w - 25)));
    }
    return row(n >= 14 && item.hint ? pair(t, lead, t.muted(t.clip(clean(item.hint), n)), w) : t.clip(lead, w));
  });
}

function activity(app, t, w, h) {
  const items = jumpList(app);
  if (items.length) {
    const title = app.input.text[0] === '@' ? 'switch agent' : 'commands';
    const top = h > 2 ? [...(h > 6 ? [''] : []), frameHeading(t, title, (app.match + 1) + '/' + items.length, w), ...(h > 6 ? [''] : [])] : [];
    return [...top, ...optionRows(t, items, app.match, w, h - top.length)];
  }
  if (!app.feed.length || app.showOverview) return app.input.text ? [] : overview(app, t, w, h);
  const lines = [];
  for (const item of app.feed) {
    const paint = item.kind === 'error' ? t.rose : item.kind.startsWith('you') ? t.sky : t.mint;
    lines.push(paint(clean(item.kind)), ...wrap(item.text, w - 2).map(s => '  ' + s), '');
  }
  lines.pop();
  const showBar = h >= 4 && (lines.length > h || app.scroll > 0);
  const bodyH = showBar ? h - 1 : h;
  app.maxScroll = Math.max(0, lines.length - bodyH);
  const offset = app.scroll = Math.min(app.scroll, app.maxScroll);
  const end = lines.length - offset;
  const start = Math.max(0, end - bodyH);
  const visible = lines.slice(start, end);
  if (!showBar) return visible;
  const pos = `${start + 1}-${end}/${lines.length}`;
  const info = offset > 0 ? `${pos}  ${t.dot}  scroll or esc for latest` : `${pos}  ${t.dot}  scroll / pgup`;
  return [frameHeading(t, 'chat', info, w), ...visible];
}

export function fieldRows(t, rows, w) {
  const out = [];
  for (const [label, value] of rows) {
    if (value == null || value === '') continue;
    const name = clean(label);
    const val = typeof value === 'object' ? JSON.stringify(value) : String(value);
    const ink = ['simulation', 'funds check'].includes(label) ? (value === 'passed' ? t.mint : t.gold) :
      label === 'balance' && /^[\d.]+ /.test(val) ? t.mint : s => s;
    const left = w < 38 || width(name) >= 14 || (width(val) > w - 14 && ['address', 'from', 'to', 'circle', 'receipt', 'certificate', 'request ID', 'graph root', 'model root', 'program root', 'executor root'].includes(label)) ? 0 : 14;
    const exact = ['address', 'from', 'to', 'circle', 'message', 'call data', 'payload', 'receipt', 'arguments', 'value', 'graph root', 'model root', 'program root', 'executor root', 'pinned set', 'request ID', 'certificate'].includes(label);
    const lines = wrap(val, w - left, exact);
    if (!left) out.push(t.muted(name));
    lines.forEach((line, i) => out.push((left ? t.muted(pad(i ? '' : name, left)) : '') + ink(line)));
  }
  return out;
}

export function detailLines(app, t, o, w) {
  const out = [];
  const fields = (...rows) => out.push(...fieldRows(t, rows, w));
  const para = s => { if (s) out.push('', ...wrap(s, w)); };
  const title = label => out.push(...wrap(label, w).map(t.title), t.rule(w));
  if (o.locked) return [t.gold('locked'), ...wrap('This record could not be opened with your current keys.', w)];
  switch (app.tab) {
    case 'agents': {
      const run = app.runs.has(o.id);
      const label = agentName(o.id), state = run ? 'working' : agentState(o);
      const icon = stateMark(t, o, run);
      const tone = run || !connected(o) ? t.gold : t.mint;
      const stateLabel = icon + ' ' + tone(state);
      if (width(label + stateLabel) + 3 <= w) out.push(t.title(label) + '   ' + stateLabel);
      else out.push(t.title(label), stateLabel);
      out.push(t.rule(w));
      if (o.checking) break;
      const target = '@' + handle(o.id);
      const mode = o.id === 'kimi' ? 'skill + CLI' : 'MCP ' + t.dot + ' ' + mcpToolCount + ' tools';
      fields(['command', target], ['binary', o.bin], ['account', o.authenticated && o.detail || ''],
        [o.wired ? 'connection' : 'connect via', mode], ['default', app.activeAgent === o.id ? 'yes' : 'no']);
      if (!o.installed) {
        para('Install ' + label + ' on this machine, then refresh with r.');
        break;
      }
      if (!connected(o)) {
        para(o.authenticated ? 'Press enter and choose connect to link this Circle.' : 'Sign in to ' + label + ' and reconnect from this list.');
        break;
      }
      const tasks = openWork(app).filter(h => h.to_agent === o.id || h.to_agent === 'any');
      const queue = relatedRequests(app, 'agents', o);
      if (queue.length || tasks.length) {
        out.push('', t.title('open work'));
        if (queue.length) fields(['approvals', queue.map(p => '#' + p.id + '  ' + proposalTitle(p)).join('\n')]);
        if (tasks.length) fields(['handoffs', tasks.map(h => '#' + h.hid + '  ' + h.title).join('\n')]);
      }
      if (!app.errors.approvals || app.demo) {
        const readable = app.secrets.filter(s => s.policy === 'agent-readable').length;
        out.push('', t.title('Circle access'));
        fields(['memory', 'shared notes and handoffs'],
          ['secrets', app.errors.secrets || app.loading ? 'open secrets to check access' :
            readable ? readable + ' marked agent-readable' : 'no agent-readable values'],
          ['owner review', 'transfers, signatures and compute quotes']);
      } else para('Agent session unavailable. Run octra unlock to reconnect.');
      const cue = run ? 'Stop the current prompt from actions.' : 'Type ' + target + ' on home to chat with ' + label + '.';
      out.push('', ...wrap(cue, w).map(t.mint));
      break;
    }
    case 'wallets': {
      title(o.name);
      fields(['balance', balance(app, o) || app.balances.get(o.name)?.error || 'enter to check'], ['network', chainName(o.chain)],
        ['access', o.is_primary ? 'primary signer' : o.has_signer ? 'signer' : 'watch only'], ['address', o.address]);
      if (o.is_primary) para('Pays for Circle writes on this network. Press enter for receive/funding instructions, transaction history, or /send.');
      else para(o.description);
      const requests = relatedRequests(app, 'wallets', o);
      if (requests.length) {
        out.push('', t.title('waiting for approval'));
        for (const p of requests) fields(['#' + p.id, agentName(p.agent) + ' ' + t.next + ' ' + proposalTitle(p)]);
        out.push('', ...wrap('Press a to review ' + (requests.length === 1 ? 'this request.' : 'the first request.'), w).map(t.mint));
      }
      const result = app.tokens.get(o.name);
      if (result?.unavailable_programs?.length) para('Partial token balances. Choose check tokens to retry.');
      if (result?.tokens?.length) para(result.tokens.map(x => tokenAmount(x) + '  ' + (x.symbol || x.mint || x.contract)).join('\n'));
      else if (result && !result.unavailable_programs?.length) para('No tokens found.');
      const hist = app.txHistory?.get(o.name);
      const localExec = app.approvals.filter(p => p.wallet === o.name && p.status === 'executed' && p.result?.tx_hash);
      out.push('', t.title('recent transactions'));
      if (hist?.loading) {
        out.push(t.muted('loading transaction history...'));
      } else if (hist?.error) {
        out.push(...wrap(hist.error, w).map(t.gold));
        out.push(t.muted('press enter -> transaction history to retry'));
      } else {
        const seenHash = new Set();
        const rows = [];
        for (const tx of (hist?.transactions || [])) {
          if (tx.hash) seenHash.add(tx.hash.toLowerCase());
          const dir = tx.direction === 'in' ? t.mint('in ') : tx.direction === 'out' ? t.gold('out') : t.sky('tx ');
          const amt = tx.amount && tx.amount !== '0' ? tx.amount + ' ' + (tx.unit || '')
            : (tx.op && tx.op !== 'standard' ? tx.op : tx.method || (tx.amount ? '0 ' + (tx.unit || '') : 'tx'));
          const meta = tx.epoch != null ? 'ep' + tx.epoch : tx.block != null ? '#' + tx.block : tx.slot != null ? 'slot ' + tx.slot : tx.status || '';
          const shortHash = tx.hash ? short(tx.hash, 8, 6, t.more) : '';
          rows.push(pair(t, dir + ' ' + clean(amt) + (shortHash ? '  ' + t.muted(shortHash) : ''), t.muted(clean(tx.status === 'failed' ? 'failed' : meta)), w));
        }
        for (const p of localExec) {
          const h = String(p.result.tx_hash);
          if (seenHash.has(h.toLowerCase())) continue;
          rows.unshift(pair(t, t.gold('out') + ' ' + clean(proposalTitle(p)) + '  ' + t.muted(short(h, 8, 6, t.more)), t.mint('session'), w));
        }
        if (rows.length) {
          out.push(...rows.slice(0, 6));
          out.push(t.muted('press enter -> transaction history for full details'));
        } else {
          if (hist?.nonce != null) out.push(t.muted('outbound txs onchain: ' + hist.nonce));
          if (hist?.note) out.push(...wrap(hist.note, w).map(t.muted));
          else if (hist) out.push(t.muted('no transactions found for this address yet'));
          else out.push(t.muted('press enter -> transaction history to load'));
        }
        if (hist?.explorer_url) out.push(t.sky(t.clip(hist.explorer_url, w)));
      }
      break;
    }
    case 'secrets':
      title(o.name);
      fields(['access', o.policy], ['value', t.mask.repeat(8)], ['revision', o.rev], ['variables', o.env_keys?.join(', ')]);
      para(policies[o.policy]); para(o.description);
      if (o.policy === 'env-only') para('octra exec --secret ' + o.name + ' -- <command>');
      break;
    case 'memory': {
      const localOnly = Array.isArray(o.tags) && o.tags.includes('local-only');
      title(o.title || o.slot);
      fields(['slot', o.slot], ['visibility', localOnly ? 'local-only (hidden from cloud agents)' : 'shared across connected agents'],
        ['revision', o.rev], ['tags', o.tags?.join(', ')]);
      para(o.body);
      break;
    }
    case 'handoffs': {
      const full = app.details.get(o.hid) || o;
      const localOnly = Boolean(full.private || o.private || o.to_agent === 'local');
      title('#' + o.hid + '  ' + (full.title || 'handoff'));
      fields(['route', agentName(o.from_agent) + ' ' + t.next + ' ' + agentName(o.to_agent)],
        ['visibility', localOnly ? 'local-only (hidden from cloud agents)' : 'shared'],
        ['status', handoffStatus(o) + (o.priority ? ' / ' + o.priority : '')], ['memory', full.ctx_slots?.join(', ')]);
      para(full.summary);
      if (full.body !== full.summary) para(full.body);
      para(full.next_steps?.join('\n'));
      for (const n of full.timeline || []) para(n.locked ? 'locked note' : agentName(n.agent) + '  ' + n.body);
      para(full.result?.summary);
      break;
    }
    case 'approvals':
      title('#' + o.id + '  ' + o.status);
      fields(...reviewFields(o));
      break;
  }
  return out;
}

const emptyMessages = {
  memory: 'Save instructions or decisions that agents should share.',
  handoffs: 'Give an agent a task, a priority and an optional memory note.',
  wallets: 'Add a signer or watch an address.',
  secrets: 'Store a value and choose who can read it.',
  approvals: 'Requests for transfers, signatures and compute quotes will appear here.'
};

function browse(app, t, w, h) {
  const tab = app.tab, index = app.cursor[tab] || 0;
  const list = app[tab], item = current(app);
  const action = newActions[tab];
  const hasAdd = Boolean(action && !app.errors[tab] && !app.loading && list.length > 0);
  const onAdd = hasAdd && index === list.length;
  const totalRows = list.length + (hasAdd ? 1 : 0);
  const count = list.length ? (onAdd ? 'new' : (index + 1) + '/' + list.length) : '';
  if (app.errors[tab] || (!item && !onAdd)) {
    const failure = app.errors[tab];
    const label = failure ? 'could not load ' + tab : app.loading ? 'loading ' + tab : 'no ' + tab + ' yet';
    const copy = failure || (app.loading ? '' : emptyMessages[tab] || '');
    const cue = failure ? 'r  retry' : action && !app.loading ? 'enter / n  ' + action : '';
    const block = [center((failure ? t.gold('!') : t.iris(t.small)) + '  ' + t.title(label), w), '',
      ...wrap(copy, Math.min(w, 50)).map(s => center(t.muted(s), w)), ...(cue ? ['', center(t.sky(cue), w)] : [])];
    return [...blank(Math.floor((h - block.length) / 2)), ...block].slice(0, h);
  }
  const split = w >= 69 && h >= 7;
  const gutter = w < 86 ? 1 : 2;
  const lw = split ? clamp(Math.floor(w * 0.34), 25, 43) : w;
  const rw = split ? w - lw - (2 * gutter + 1) : w;
  const leftHeight = split ? h : h < 7 ? 1 : Math.min(5, Math.floor(h / 3));
  const twoLines = split && h >= 11 && !['agents', 'secrets'].includes(tab);
  const stride = twoLines ? (h >= totalRows * 3 + 2 ? 3 : 2) : 1;
  const slotCount = Math.max(1, Math.floor((leftHeight - (split ? 2 : 0)) / stride));
  const first = clamp(index - Math.floor(slotCount / 2), 0, Math.max(0, totalRows - slotCount));
  const left = split ? [pair(t, t.title(tab), t.muted(count), lw), t.rule(lw)] : [];
  for (let n = first; n < Math.min(first + slotCount, totalRows); n++) {
    const on = n === index;
    const lead = (on ? t.arrow : ' ') + ' ';
    if (hasAdd && n === list.length) {
      const addLabel = '+ ' + action;
      const line = pair(t, lead + addLabel, on ? '' : t.muted('n'), lw - 1, 1);
      left.push(on ? t.focus(pad(line, lw)) : t.sky(line));
      if (twoLines) left.push('  ' + t.muted(t.clip('press enter to ' + action, lw - 2)));
      if (stride === 3) left.push('');
      continue;
    }
    const row = list[n];
    const [title, sub] = describe(app, tab, row);
    let label = clean(title), badge = '';
    if (tab === 'agents') {
      label = stateMark(t, row, app.runs.has(row.id)) + ' ' + label;
      badge = agentBadge(app, t, row);
    } else if (tab === 'secrets') badge = t.muted(clean(row.policy));
    else if (row.pinned) badge = t.gold('pinned');
    else if (row.is_primary) badge = t.gold('primary');
    else if (tab === 'approvals' && row.status === 'pending') badge = t.gold(t.mark);
    else if (stride === 1 && lw >= 32) badge = t.muted(t.clip(clean(sub), Math.floor(lw * 0.4)));
    if (!split && on && lw < 31) badge = t.muted(count);
    if (width(lead + label + badge) + 2 > lw && !split && lw < 23) badge = '';
    const line = pair(t, lead + label, badge, lw - 1, 1);
    left.push(on ? t.focus(pad(line, lw)) : line);
    if (twoLines) left.push('  ' + t.muted(t.clip(clean(sub), lw - 2)));
    if (stride === 3) left.push('');
  }
  const rh = split ? h : h - left.length - 1;
  const lines = onAdd
    ? [t.title('+ ' + action), t.rule(rw), '', ...wrap(emptyMessages[tab] || '', rw), '', t.mint('Press enter to ' + action + '.')]
    : detailLines(app, t, item, rw);
  const canScroll = lines.length > rh && rh > 1;
  const visible = Math.max(0, rh - Number(canScroll));
  app.pageSize = visible;
  app.maxScroll = Math.max(0, lines.length - visible);
  const offset = app.scroll = clamp(app.scroll, 0, app.maxScroll);
  const detail = lines.slice(offset, offset + visible);
  if (canScroll) detail.push(t.muted(pair(t, 'pgup/dn', (offset + 1) + '-' + (offset + visible) + '/' + lines.length, rw)));
  if (!split) return [...left, t.rule(w), ...detail];
  const middle = space(gutter) + t.line(t.bar) + space(gutter);
  return Array.from({ length: h }, (_, i) => pad(left[i] || '', lw) + middle + (detail[i] || ''));
}

export function frame(app, t, w, h) {
  w = Math.max(1, w); h = Math.max(1, h);
  if (w < 20 || h < 7) return [fit(brand(t), w), fit('resize to 21 x 7', w), fit('ctrl+c  quit', w)].slice(0, h);
  const margin = w >= 100 ? 3 : w >= 38 ? 2 : 1;
  const inner = w - 2 * margin;
  const indent = space(margin);
  let rows;
  if (app.dialog) {
    const top = h >= 22 && w >= 52 ? [header(app, t, inner, 22)[0], t.rule(inner)] : [];
    rows = [...top, ...dialogView(app, t, inner, h - top.length, !top.length)];
  } else {
    const top = header(app, t, inner, h);
    const home = app.tab === 'home';
    const input = home ? prompt(app, t, inner, h >= 11 ? 3 : 1) : [];
    const gap = !home && h >= 20 ? [''] : [];
    const base = !home && h >= 12 ? [t.rule(inner)] : [];
    const inset = h >= 27 ? [''] : [];
    const rest = h - top.length - input.length - base.length - gap.length - inset.length - 1;
    const body = home ? activity(app, t, inner, rest) : browse(app, t, inner, rest);
    rows = [...top, ...gap, ...body.slice(0, rest), ...blank(rest - body.length), ...input, ...base,
      bottom(app, t, inner), ...inset];
  }
  return Array.from({ length: h }, (_, i) => rows[i] ? indent + fit(rows[i], inner) : '');
}

export const dialogItems = (app, d) => d.type === 'find' ? findItems(app, d.field.text) : d.options || [];

function dialogView(app, t, outer, h, compact) {
  const d = app.dialog;
  const w = Math.min(78, outer);
  const items = dialogItems(app, d);
  const focus = items[d.index || 0];
  const count = items.length > 1 && d.type !== 'confirm' ? (d.index + 1) + '/' + items.length : d.step || '';
  const context = app.demo ? (w < 23 ? 'demo' : 'preview') : clean(app.network);
  const title = compact && context && d.type === 'confirm' ?
    pair(t, t.title(clean(d.title)), t.badge(' ' + context + ' '), w, 1) : frameHeading(t, d.title, count, w);
  const spacious = h >= 16;
  const top = [title, ...(spacious ? [''] : [])];
  const bottom = [], desc = [];
  if (d.description) {
    const description = wrap(d.description, w);
    if (d.type === 'confirm') desc.push(...description.map(app.demo ? t.muted : t.gold), ...(spacious ? [''] : []));
    else desc.push(...description);
  }
  if (d.fields) desc.push(...fieldRows(t, d.fields, w));
  if (d.error) bottom.push(t.clip(t.rose('! ' + clean(d.error)), w));
  if (d.field) {
    const lead = t.sky(t.arrow + ' ');
    const rows = d.multiline && !d.mask
      ? inputRows(t, d.field, w - 2, clamp(Math.floor(h / 3), 1, 10), d.hint)
      : [inputLine(t, d.field, w - 2, d.hint || '', d.mask)];
    const lines = [...rows.map(row => (row.includes(CURSOR) ? lead : '  ') + row), t.rule(w)];
    if (d.type === 'find') top.push(...lines);
    else {
      if (spacious) bottom.push('');
      bottom.push(...lines);
    }
  }
  if (d.type === 'confirm') {
    const buttons = items.map((o, i) => {
      const label = clean(o.label);
      return d.index === i ? t.active(label) : (o.danger ? t.rose : t.muted)(' ' + label + ' ');
    });
    if (spacious) bottom.push('');
    if (width(buttons.join('   ')) <= w) bottom.push(buttons.join('   '));
    else if (h >= 10) bottom.push(...buttons.map(s => fit(s, w)));
    else bottom.push(t.clip(buttons[d.index], w));
  }
  const canPick = ['pick', 'find'].includes(d.type);
  const instructions = d.type === 'confirm' ? [[t.tabs, 'choose'], ['enter', 'confirm'], ['esc', 'cancel']] :
    canPick ? [[t.keys, 'choose'], ['enter', 'select'], ['esc', 'back']] :
    d.type === 'info' ? [['esc', 'close'], [t.keys, 'scroll']] :
    [['enter', 'continue'], ['esc', 'cancel'], d.multiline && ['ctrl+j', 'new line'], ['ctrl+u', 'clear']];
  if (spacious) bottom.push('');
  bottom.push(keys(t, w, instructions));
  const avail = Math.max(1, h - top.length - bottom.length - (h > 12 ? 2 : 0));
  const body = [];
  if (canPick) {
    if (desc.length && avail > 3) body.push(...desc.slice(0, Math.min(3, avail - 3)).map(t.muted), '');
    const hint = focus?.hint && avail - body.length > 2 &&
      w - (w >= 54 && width(focus.label) <= 21 ? 25 : width(focus.label) + 4) < width(focus.hint);
    const hintRows = hint ? wrap(focus.hint, w).slice(0, Math.min(2, avail - body.length - 2)) : [];
    const size = Math.min(12, avail - body.length - hintRows.length - (hint ? 1 : 0));
    body.push(...optionRows(t, items, d.index, w, size));
    if (hint) body.push('', ...hintRows.map(t.muted));
  } else {
    const scroll = desc.length > avail;
    const lines = Math.max(1, avail - (scroll && avail > 1 ? 1 : 0));
    d.maxScroll = Math.max(0, desc.length - lines);
    d.pageSize = lines;
    const offset = d.scroll = clamp(d.scroll, 0, d.maxScroll);
    body.push(...desc.slice(offset, offset + lines));
    if (scroll && avail > 1) body.push(pair(t, t.sky(d.type === 'confirm' && w > 32 ? t.keys + ' scroll' : 'pgup/dn'), t.muted((offset + 1) + '-' + (offset + lines) + '/' + desc.length), w));
  }
  const box = [...top, ...body, ...bottom];
  const left = space(Math.floor((outer - w) / 2));
  const offset = d.type === 'find' ? Math.min(Math.floor(h / 5), h - box.length) : Math.floor((h - box.length) / 2);
  return [...blank(offset), ...box.map(s => left + s)];
}
