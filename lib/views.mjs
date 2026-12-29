import { center, clean, CURSOR, fit, inputLine, inputRows, pad, space, width, wrap } from './terminal.mjs';
import { orbit, spinner } from './portal.mjs';
import {
  agentName, agentState, balance, chainName, connected, current, describe, findItems, handle, handoffStatus,
  jumpList, newActions, nextAction, openWork, pending, policies, promptRoute, proposalTitle, reviewFields, sections, tokenAmount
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

function header(app, t, w, h) {
  const full = h >= 18, roomy = w >= 77;
  const brand = t.iris(t.star) + ' ' + t.title('octra');
  const network = (app.network === 'mainnet' ? t.gold : t.muted)(clean(app.network));
  const money = app.status?.balance != null && w >= 47 ? t.mint(clean(app.status.balance) + ' OCT') : '';
  const label = clean(app.workspace || app.status?.info?.name || app.status?.handle);
  const left = brand + (label && w >= 44 ? t.line('  /  ') + t.muted(label) : '');
  const ttl = app.session?.ttl_remaining_sec;
  const badge = app.demo ? t.gold(roomy ? 'offline preview' : 'preview') :
    app.session && roomy ? t.mint(t.mark) + t.muted(' session' + (ttl == null ? '' : ' ' + Math.ceil(ttl / 60) + 'm')) : '';
  const right = w < 34 ? badge || network : t.join([money, network, badge]);
  const top = pair(t, width(left) + width(right) > w - 2 && w < 60 ? brand : left, right, w);
  const count = pending(app).length;
  const nav = (numbers, gap) => sections.map((name, i) => {
    const text = (numbers ? (i + 1) + ' ' : '') + name;
    const suffix = name === 'approvals' && count ? t.gold(' (' + count + ')') : '';
    return (app.tab === name ? t.sky(t.strong('[' + text + ']')) : t.muted(text)) + suffix;
  }).join(space(gap));
  let tabs = nav(true, 3);
  if (width(tabs) > w) tabs = nav(false, 3);
  if (width(tabs) > w) tabs = nav(false, 1);
  if (width(tabs) > w) {
    const i = sections.indexOf(app.tab), n = sections.length;
    tabs = (w >= 43 ? t.muted(sections[(i + n - 1) % n]) + '  ' : '') +
      t.sky('[' + app.tab + ']') + (w >= 27 ? '  ' + t.muted(sections[(i + 1) % n]) : '');
    tabs = pair(t, tabs, t.muted(i + 1 + '/' + n), w);
  }
  return [...(h >= 28 ? [''] : []), top, ...(full ? [''] : []), tabs, ...(full ? [t.rule(w)] : [])];
}

function bottom(app, t, w) {
  if (app.busy) return fit(spinner(t, app.spin) + ' ' + t.sky(clean(app.busy)), w);
  if (app.toast) return t.clip((app.toast.err ? t.rose('! ') : t.mint(t.tick + ' ')) + clean(app.toast.text), w);
  if (app.tab === 'home') {
    if (app.runs.size && !app.input.text) return pair(t, t.mint(t.mark + ' working  ') +
      [...app.runs.keys()].map(agentName).join(', '), t.muted('2 agents  /  7 approvals'), w);
    if (jumpList(app).length) return keys(t, w, [[t.keys, 'choose'], ['tab', 'complete'], ['enter', 'use'], ['esc', 'clear']]);
    return w < 38 ? keys(t, w, [['tab', 'next'], ['/', 'menu'], ['^c', 'quit']]) :
      keys(t, w, [['tab', 'browse'], ['ctrl+k', 'find'], ['/', 'commands'], ['@', 'agent'], ['ctrl+c', 'quit']]);
  }
  const action = newActions[app.tab];
  if (app.errors[app.tab]) return keys(t, w, [['r', 'retry'], ['esc', 'home'], ['ctrl+k', 'find']]);
  if (!current(app)) return keys(t, w, [action && ['n', action], ['esc', 'home'], ['r', 'refresh'], ['ctrl+k', 'find']]);
  if (w < 38) return keys(t, w, [['enter', 'open'], action && ['n', 'new'], ['esc', 'back']]);
  return keys(t, w, [[t.keys, 'select'], ['enter', app.tab === 'approvals' ? 'review' : 'actions'],
    action && ['n', action], ['esc', 'home'], ['ctrl+k', 'find'], ['pgup/dn', 'scroll']]);
}

function prompt(app, t, w, h) {
  const focus = nextAction(app);
  const prefix = (w >= 44 ? t.iris(promptRoute(app)) + ' ' : '') + t.sky(t.arrow) + ' ';
  const example = app.activeAgent === 'onchain' ? '@onchain' : app.activeAgent ? '@' + handle(app.activeAgent) : '/agents';
  const hint = w < 32 ? 'type / for menu' : w < 55 ? 'try / or balances' : 'try balances, /send or ' + example;
  const line = prefix + inputLine(t, app.input, Math.max(1, w - width(prefix)), hint);
  if (h < 3) return [line];
  const cue = app.input.text ? '' : ' enter ' + t.next + ' ' + focus.action + ' ';
  const show = cue && width(cue) + 5 <= w;
  return [t.rule(show ? w - width(cue) - 2 : w) + (show ? t.muted(cue) + t.rule(2) : ''), line, t.rule(w)];
}

function launchpad(app, t, w, h) {
  const focus = nextAction(app);
  if (w < 32 || h < 5) {
    const requests = pending(app).length;
    const line = requests ? requests + ' pending' : focus.action;
    const compact = [t.iris(t.star) + '  ' + t.title(line)];
    if (h > 2 && requests) compact.push(t.clip('   ' + clean(proposalTitle(pending(app)[0])), w));
    if (h >= 4) compact.push('', t.sky('enter') + ' ' + (requests ? 'review' : 'open'));
    return [...blank(Math.floor((h - compact.length) / 2)), ...compact].slice(0, h);
  }
  const ready = app.agents.filter(connected).length, count = openWork(app).length;
  const facts = [
    app.errors.agents ? 'agents unavailable' : app.agents.some(a => a.checking) ? 'checking agents' : ready + ' connected',
    app.errors.handoffs ? 'handoffs unavailable' : count + ' open handoff' + (count === 1 ? '' : 's'),
    app.errors.wallets ? 'wallets unavailable' : app.wallets.length + ' wallet' + (app.wallets.length === 1 ? '' : 's')
  ];
  const graphWidth = h >= 8 && w >= 63 ? 30 : 0;
  const bodyW = w - graphWidth;
  const title = (pending(app).length ? t.gold : t.iris)(t.star) + '  ' + t.title(clean(focus.title));
  const body = [t.clip(title, bodyW)];
  const details = wrap(focus.detail, Math.max(2, bodyW - 3));
  if (h > 1) body.push(...details.slice(0, h >= 6 ? 2 : 1).map(s => '   ' + t.muted(s)));
  if (h >= 4 && !app.loading) {
    body.push('');
    if (focus.tab === 'handoffs' && count && !pending(app).length) {
      facts[1] = app.memory.length + (app.memory.length === 1 ? ' note' : ' notes');
    }
    let summary = t.join(facts);
    if (width(summary) > bodyW - 3) summary = t.join(facts.slice(0, 2));
    body.push('   ' + t.clip(summary, bodyW - 3));
  }
  if (h >= 6 && !app.loading) {
    const id = app.activeAgent;
    const line = app.demo ? (bodyW < 40 ? 'Sample data only.' : 'Sample data stays in this terminal.') :
      id ? 'Default agent  ' + agentName(id) : app.computeModel ? 'Onchain model  ' + (app.computeModel.label || 'configured') : app.agents.some(a => a.checking) ? 'Checking local agents' : 'Connect an agent in /agents or set /model';
    body.push(...wrap(line, Math.max(2, bodyW - 3)).slice(0, 2).map(s => '   ' + t.muted(s)));
  }
  const art = graphWidth ? orbit(t) : [];
  const height = Math.max(body.length, art.length);
  const off = Math.floor((height - body.length) / 2);
  const indent = space(Math.max(0, Math.floor((w - graphWidth - 50) / 2)));
  const block = Array.from({ length: height }, (_, i) =>
    indent + pad(art[i] || '', graphWidth) + (body[i - off] || ''));
  const issues = Object.keys(app.errors).filter(s => s !== 'approvals');
  if (issues.length && h > height) block.push(t.gold('! ' + issues.join(', ') + ' unavailable. Use /refresh to retry.'));
  const work = app.handoffs.filter(o => !o.locked && ['open', 'claimed'].includes(o.status));
  if (h - block.length >= 14 && work.length && w >= 59) {
    block.push('', frameHeading(t, 'active handoffs', 'press 3 to view all', w), '');
    for (const item of work.slice(0, Math.min(4, h - block.length - 8))) {
      const agent = agentName(item.to_agent);
      block.push(pair(t, t.muted(pad('#' + item.hid, 7)) + clean(item.title || 'handoff'),
        t.join([t.sky(clean(agent)), t.muted(clean(handoffStatus(item)))]), w));
    }
    block.push('');
  }
  if (h - block.length >= 6 && w >= 48) {
    const tips = [
      ['/handoffs new', w < 58 ? 'assign work with a note' : 'give an agent a task and attach a note'],
      ['/send', w < 58 ? 'review a transfer' : 'choose a wallet and review a transfer'],
      ['/secret', w < 58 ? 'store a private value' : 'store a value and choose who can read it']
    ];
    block.push('', frameHeading(t, 'quick actions', '', w), '',
      ...tips.map(([cmd, desc]) => t.sky(pad(cmd, 18)) + t.muted(desc)));
  }
  return [...blank(Math.floor((h - block.length) / 2)), ...block].slice(0, h);
}

export function optionRows(t, items, idx, w, h) {
  if (h < 1) return [];
  if (!items.length) return [t.muted('no matches')];
  const size = Math.min(items.length, h);
  const start = clamp(idx - Math.floor(size / 2), 0, items.length - size);
  return items.slice(start, start + size).map((item, i) => {
    const on = i + start === idx;
    const active = item.danger ? t.rose : t.sky;
    const label = clean(item.label);
    const lead = on ? active(t.arrow + ' ') + active(t.strong(label)) : '  ' + (item.danger ? t.rose(label) : label);
    const n = w - width(lead) - 2;
    if (w >= 54 && item.hint && width(lead) <= 23) {
      return pad(lead, 25) + t.muted(t.clip(clean(item.hint), w - 25));
    }
    return n >= 14 && item.hint ? pair(t, lead, t.muted(t.clip(clean(item.hint), n)), w) : t.clip(lead, w);
  });
}

function activity(app, t, w, h) {
  const items = jumpList(app);
  if (items.length) {
    const title = app.input.text[0] === '@' ? 'route one prompt' : 'commands';
    const top = h > 2 ? [...(h > 6 ? [''] : []), frameHeading(t, title, (app.match + 1) + '/' + items.length, w), ...(h > 6 ? [''] : [])] : [];
    return [...top, ...optionRows(t, items, app.match, w, h - top.length)];
  }
  if (!app.feed.length) return launchpad(app, t, w, h);
  const lines = [];
  for (const item of app.feed) {
    const paint = item.kind === 'error' ? t.rose : item.kind.startsWith('you') ? t.sky : t.mint;
    lines.push(paint(clean(item.kind)), ...wrap(item.text, w - 2).map(s => '  ' + s), '');
  }
  lines.pop();
  app.maxScroll = Math.max(0, lines.length - h);
  const offset = Math.min(app.scroll, app.maxScroll);
  return lines.slice(Math.max(0, lines.length - offset - h), lines.length - offset);
}

export function fieldRows(t, rows, w) {
  const out = [];
  for (const [label, value] of rows) {
    if (value == null || value === '') continue;
    const name = clean(label);
    const val = typeof value === 'object' ? JSON.stringify(value) : String(value);
    const ink = ['simulation', 'funds check'].includes(label) && value !== 'passed' ? t.gold : s => s;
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
  const title = label => out.push(...wrap(label, w).map(t.title), '');
  if (o.locked) return [t.gold('locked'), ...wrap('This record could not be opened with your current keys.', w)];
  switch (app.tab) {
    case 'agents': {
      title(agentName(o.id));
      fields(['status', app.runs.has(o.id) ? 'working' : agentState(o)], ['integration', o.wired ? (o.id === 'kimi' ? 'skill + CLI' : 'MCP') : 'unlinked'],
        ['default', app.activeAgent === o.id ? 'yes' : 'no'], ['account', o.authenticated && o.detail || '']);
      if (o.checking) break;
      if (!o.installed) para('Install ' + agentName(o.id) + ' on this machine, then refresh with r.');
      else if (app.runs.has(o.id)) para('You can review requests in approvals while this prompt runs. Press enter for stop options.');
      else if (!connected(o)) para('Press enter to connect this agent to your Circle.');
      else para('Use @' + handle(o.id) + ' for one prompt or press enter to launch a session.');
      const tasks = openWork(app).filter(h => h.to_agent === o.id || h.to_agent === 'any');
      if (tasks.length) para('Open work\n' + tasks.map(h => '#' + h.hid + '  ' + h.title).join('\n'));
      break;
    }
    case 'wallets': {
      title(o.name);
      fields(['balance', balance(app, o) || app.balances.get(o.name)?.error || 'enter to check'], ['network', chainName(o.chain)],
        ['access', o.is_primary ? 'primary signer' : o.has_signer ? 'signer' : 'watch only'], ['address', o.address]);
      if (o.is_primary) para('Pays for Circle writes on this network.');
      else para(o.description);
      const result = app.tokens.get(o.name);
      if (result?.unavailable_programs?.length) para('Partial token balances. Choose check tokens to retry.');
      if (result?.tokens?.length) para(result.tokens.map(x => tokenAmount(x) + '  ' + (x.symbol || x.mint || x.contract)).join('\n'));
      else if (result && !result.unavailable_programs?.length) para('No tokens found.');
      break;
    }
    case 'secrets':
      title(o.name);
      fields(['access', o.policy], ['value', t.mask.repeat(8)], ['revision', o.rev], ['variables', o.env_keys?.join(', ')]);
      para(policies[o.policy]); para(o.description);
      if (o.policy === 'env-only') para('octra exec --secret ' + o.name + ' -- <command>');
      break;
    case 'memory':
      title(o.title || o.slot);
      fields(['slot', o.slot], ['revision', o.rev], ['tags', o.tags?.join(', ')]);
      para(o.body);
      break;
    case 'handoffs': {
      const full = app.details.get(o.hid) || o;
      title('#' + o.hid + '  ' + (full.title || 'handoff'));
      fields(['route', agentName(o.from_agent) + ' ' + t.next + ' ' + agentName(o.to_agent)],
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
  approvals: 'Requests to send funds or sign messages will appear here.'
};

function browse(app, t, w, h) {
  const tab = app.tab, index = app.cursor[tab] || 0;
  const list = app[tab], item = current(app);
  const count = list.length ? index + 1 + '/' + list.length : '';
  const action = newActions[tab];
  if (app.errors[tab] || !item) {
    const failure = app.errors[tab];
    const label = failure ? 'could not load ' + tab : app.loading ? 'loading ' + tab : 'no ' + tab + ' yet';
    const copy = failure || (app.loading ? '' : emptyMessages[tab] || '');
    const cue = failure ? 'r  retry' : action && !app.loading ? 'n  ' + action : '';
    const block = [center((failure ? t.gold('!') : t.iris(t.small)) + '  ' + t.title(label), w), '',
      ...wrap(copy, Math.min(w, 50)).map(s => center(t.muted(s), w)), ...(cue ? ['', center(t.sky(cue), w)] : [])];
    return [...blank(Math.floor((h - block.length) / 2)), ...block].slice(0, h);
  }
  const split = w >= 71 && h >= 7;
  const lw = split ? Math.min(37, Math.floor(w * 0.37)) : w;
  const rw = split ? w - lw - 5 : w;
  const leftHeight = split ? h : h < 7 ? 1 : Math.min(5, Math.floor(h / 3));
  const stride = split && h >= 12 ? (h >= 3 * list.length + 2 ? 3 : 2) : 1;
  const slotCount = Math.max(1, Math.floor((leftHeight - (split ? 2 : 0)) / stride));
  const first = clamp(index - Math.floor(slotCount / 2), 0, list.length - slotCount);
  const left = split ? [frameHeading(t, tab, count, lw), ''] : [];
  for (let n = first; n < Math.min(first + slotCount, list.length); n++) {
    const row = list[n], on = n === index;
    const [title, sub] = describe(app, tab, row);
    const badge = row.pinned || row.is_primary || tab === 'agents' && row.id === app.activeAgent ? t.iris(t.star) :
      tab === 'approvals' && row.status === 'pending' ? t.gold(t.mark) : '';
    const lead = on ? t.sky(t.arrow + ' ') + t.sky(t.strong(clean(title))) : '  ' + clean(title);
    left.push(pair(t, lead, !split && on ? t.muted(count) :
      stride === 1 && lw >= 36 ? t.muted(t.clip(clean(sub), Math.floor(lw * 0.4))) : badge, lw, 1));
    if (stride >= 2) left.push('  ' + t.muted(t.clip(clean(sub), lw - 2)));
    if (stride === 3) left.push('');
  }
  const rh = split ? h : h - left.length - 1;
  const lines = detailLines(app, t, item, rw);
  const canScroll = lines.length > rh && rh > 1;
  const visible = Math.max(0, rh - Number(canScroll));
  app.pageSize = visible;
  app.maxScroll = Math.max(0, lines.length - visible);
  const offset = app.scroll = clamp(app.scroll, 0, app.maxScroll);
  const detail = lines.slice(offset, offset + visible);
  if (canScroll) detail.push(t.muted(pair(t, 'pgup/dn', (offset + 1) + '-' + (offset + visible) + '/' + lines.length, rw)));
  if (!split) return [...left, t.rule(w), ...detail];
  return Array.from({ length: h }, (_, i) => pad(left[i] || '', lw) + t.line('  ' + t.bar + '  ') + (detail[i] || ''));
}

export function frame(app, t, w, h) {
  w = Math.max(1, w); h = Math.max(1, h);
  if (w < 20 || h < 7) return [fit(t.iris(t.star) + ' octra', w), fit('resize to 21 x 7', w), fit('ctrl+c  quit', w)].slice(0, h);
  const margin = w >= 82 ? 3 : w >= 38 ? 2 : 1;
  const inner = Math.min(108, w - 2 * margin);
  const indent = space(Math.floor((w - inner) / 2));
  let rows;
  if (app.dialog) rows = dialogView(app, t, inner, h);
  else {
    const top = header(app, t, inner, h);
    const footer = [bottom(app, t, inner), ...(h >= 28 ? [''] : [])];
    const home = app.tab === 'home';
    const input = home ? prompt(app, t, inner, h >= 11 ? 3 : 1) : [];
    const gap = h >= 18 && !home ? [''] : [];
    const rest = h - top.length - input.length - footer.length - gap.length * 2;
    const body = home ? activity(app, t, inner, rest) : browse(app, t, inner, rest);
    rows = [...top, ...gap, ...body.slice(0, rest), ...blank(rest - body.length), ...gap, ...input, ...footer];
  }
  return Array.from({ length: h }, (_, i) => rows[i] ? indent + fit(rows[i], inner) : '');
}

export const dialogItems = (app, d) => d.type === 'find' ? findItems(app, d.field.text) : d.options || [];

function dialogView(app, t, outer, h) {
  const d = app.dialog;
  const w = Math.min(78, outer);
  const items = dialogItems(app, d);
  const focus = items[d.index || 0];
  const count = items.length > 1 && d.type !== 'confirm' ? (d.index + 1) + '/' + items.length : d.step || '';
  const title = frameHeading(t, d.title, count, w);
  const spacious = h >= 16;
  const top = [title, ...(spacious ? [''] : [])];
  const bottom = [], desc = [];
  if (d.description) desc.push(...wrap(d.description, w));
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
      return d.index === i ? (o.danger ? t.rose : t.sky)('[' + label + ']') : t.muted(' ' + label + ' ');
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
