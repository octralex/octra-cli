import { clean, fit, pad, space, width, wrap, inputLine, field, spinner } from './terminal.js';
import { isPresent } from './ui-helpers.js';
export const marginFor = w => (w >= 100 ? 3 : w >= 38 ? 2 : 1);
export const fitsScreen = (w, h) => w >= 20 && h >= 7;
export const resizeNotice = (w, h) => {
  const lines = [w < 16 ? 'min 21x7' : 'resize to 21 x 7', 'ctrl+c  quit'];
  return Array.from({ length: h }, (_, i) => fit(lines[i] || '', w));
};
const limit = (v, max) => clamp(v || 0, 0, max);
export function geometry(w, h) {
  const margin = marginFor(w);
  const [inner, rim] = [w - 2 * margin, Number(h >= 27)];
  const edge = rim + (h >= 12 ? 2 : 1);
  const [room, inset] = [h - 2 * edge, Number(h >= 20)];
  return { w, h, margin, inner, rim, edge, room, inset, height: room - inset };
}
export function prose(text, w) {
  if (w <= 88 || width(text) <= 88) return wrap(text, w);
  let measure = 88;
  for (const word of String(text).split(/\s+/)) measure = Math.max(measure, width(word));
  return wrap(text, Math.min(w, measure));
}
export function shortcuts(t, w, parts) {
  const items = parts.filter(Boolean);
  const fits = (list, gap) => list.reduce((n, [k, v]) => n + width(k) + (v ? 1 + width(v) : 0) + gap, -gap) <= w;
  const gap = fits(items, 3) ? 3 : 2;
  if (!fits(items, gap)) {
    const choices = (items, gap) => items.map(([k, v]) => t.title(k) + (v ? ' ' + t.muted(v) : '')).join(space(gap));
    const preferred = items.filter(([k]) => ['enter', 'esc', 'tab', t.keys, t.tabs].includes(k));
    if (preferred.length > 1 && preferred.some(([k]) => k === 'enter')) {
      const concise = preferred.map(([k, label]) => [k, k === 'enter' ? label : '']);
      const bare = preferred.map(([k]) => [k]);
      const compact = [preferred, concise, bare, bare.filter(([k]) => ['enter', 'esc'].includes(k))].find(b => fits(b, gap));
      if (compact) return choices(compact, gap);
    }
  }
  const [kept, esc] = [[], items.find(([k]) => k === 'esc')];
  for (const item of items) {
    const add = esc && !kept.includes(esc) && item !== esc ? [...kept, item, esc] : [...kept, item];
    if (fits(add, gap)) kept.push(item);
    else if (!kept.length && esc && item !== esc && fits([[item[0]], ['esc']], gap))
      kept.push(fits([item, ['esc']], gap) ? item : [item[0]]);
    else if (item === esc && fits([...kept, ['esc']], gap)) kept.push(['esc']);
  }
  return kept.map(([key, name]) => t.title(key) + (name ? ' ' + t.muted(name) : '')).join(space(gap));
}
export function chrome(t, { h, rim, edge, inner, margin }, header, body, footer) {
  const [outside, rail] = [space(margin), edge - rim === 2 ? t.rule(inner) : ''];
  const rule = rail ? outside + rail : '';
  return Array.from({ length: h }, (_, i) => {
    if (i < rim || i >= h - rim) return '';
    if (i === rim) return outside + fit(header, inner);
    if (i === h - 1 - rim) return outside + fit(footer, inner);
    if (i < edge || i >= h - edge) return rule;
    const line = body[i - edge];
    if (rule && i === h - edge - 1 && line === rail) return '';
    return line ? outside + fit(line, inner) : '';
  });
}
const choicesCache = new WeakMap();
export function choicesLayout(t, items, selected, w, numbered = false) {
  const index = limit(selected, items.length - 1);
  let base = choicesCache.get(items);
  if (!base || base.t !== t || base.w !== w || base.numbered !== numbered || base.len !== items.length) {
    const labels = items.map(
      (item, i) => (numbered ? String(i + 1).padStart(String(items.length).length) + '  ' : '') + clean(item.label)
    );
    const col = Math.max(0, ...labels.map(width)) + 5;
    const inline = items.every(o => !o.hint || col + width(clean(o.hint)) <= w);
    const muted = s => wrap(s, w).map(t.muted);
    const notes = items.map((o, i) =>
      [width(labels[i]) + 2 > w && o.label, !inline && o.hint, o.note].filter(Boolean).flatMap(muted)
    );
    const plainRows = items.map((o, i) => {
      const label = '  ' + labels[i];
      const line = inline && o.hint ? pad(label, col) + t.muted(clean(o.hint)) : t.clip(label, w);
      return o.danger ? t.rose(line) : line;
    });
    const reserve = Math.max(0, ...notes.map(n => n.length));
    base = { t, w, numbered, len: items.length, labels, col, inline, notes, plainRows, reserve };
    choicesCache.set(items, base);
  }
  const rows = base.plainRows.slice();
  if (items[index]) {
    const o = items[index];
    const label = t.arrow + ' ' + base.labels[index];
    const line = base.inline && o.hint ? pad(label, base.col) + t.muted(clean(o.hint)) : t.clip(label, w);
    rows[index] = t.focus(pad(line, w));
  }
  return { index, rows, note: base.notes[index] || [], reserve: base.reserve };
}
export function page(t, g, opts) {
  const { header, title, meta = '', lines = [], before = [], actions = [], menu, hints = [], review = false } = opts;
  const { scroll = 0, metrics = {}, breaks = [], error = '', status = [] } = opts;
  const { inner: w, height: h, inset } = g;
  const [rows, heading] = [[], clean(title).replace(/ +\/ +/g, ' · ')];
  const [label, side] = [t.small + ' ' + heading, clean(meta)];
  const withMeta = side && width(label + side) + 3 <= w;
  rows.push(withMeta ? pad(t.title(label), w - width(side)) + t.muted(side) : t.title(t.clip(label, w)));
  rows.push(...before);
  const capacity = Math.max(1, h - rows.length);
  const [info, tail] = [width(label) > w ? [...wrap(heading, w).map(t.title), ...lines] : [...lines], []];
  let [reservation, infoTarget] = [0, info.length];
  if (menu) {
    const { index, rows: options, reserve, note } = menu;
    const context = info.length + reserve + Number(Boolean(info.length && reserve));
    const capacityLimit = menu.keepTogether
      ? capacity
      : Math.max(1, capacity - Math.min(context, Math.max(4, Math.floor(capacity / 3))));
    const size = Math.min(options.length, capacityLimit);
    const start = limit(index - Math.floor(size / 2), options.length - size);
    const spaced =
      size === options.length && !error && capacity >= size * 2 - 1 + info.length + reserve + Number(reserve > 0) + 1;
    metrics.menuStride = spaced ? 2 : 1;
    metrics.sharedRows = info.length;
    for (const option of options.slice(start, start + size)) {
      if (spaced && tail.length) tail.push('');
      tail.push(option);
    }
    if (reserve && capacity >= size + reserve + 2 + Math.min(3, info.length)) {
      tail.push('', ...note);
      reservation = reserve - note.length;
    } else if (reserve) {
      infoTarget += reserve + Number(info.length > 0);
      if (note.length) info.push(...(info.length ? [''] : []), ...note);
    }
  } else tail.push(...actions);
  if (error) {
    const issue = wrap('! ' + clean(error), w).map(t.rose);
    if (tail.length + issue.length + (info.length ? 1 : 0) < capacity) tail.push(...issue);
    else info.unshift(...issue);
  }
  if (status.length) {
    if (status.length > Math.max(1, Math.min(3, Math.floor(capacity / 3)))) {
      tail.push(t.clip(status[0], w));
      info.push(...status.slice(1));
    } else tail.push(...status);
  }
  const left = capacity - tail.length - reservation;
  if (!error && !status.length) {
    const offset = info.length - lines.length;
    for (let i = breaks.length - 1; i >= 0 && left > info.length + 2; i--)
      if (info[offset + breaks[i]] && info[offset + breaks[i] - 1]) info.splice(offset + breaks[i], 0, '');
  }
  infoTarget = Math.max(info.length, infoTarget);
  const gap = Number(tail.length && left > infoTarget && h >= 9);
  const [lead, paging] = [Number(left - gap > infoTarget && h >= 12), info.length > left];
  const indicator = paging && left > 1;
  const available = Math.max(1, left - Number(indicator) - gap - lead);
  const max = Math.max(0, info.length - available);
  const offset = limit(scroll, max);
  Object.assign(metrics, { scroll: offset, lastPage: max, pageStep: Math.max(1, available - 1), pageSize: available });
  if (lead) rows.push('');
  rows.push(...info.slice(offset, offset + available));
  const more = review && offset < max;
  const range = offset + 1 + '-' + Math.min(info.length, offset + available) + '/' + info.length;
  if (indicator)
    rows.push(width('pgup/dn' + range) + 2 <= w ? pad(t.sky('pgup/dn'), w - width(range)) + t.muted(range) : t.sky('pgup/dn'));
  if (!paging && infoTarget > info.length) rows.push(...blank(Math.min(left - gap - lead, infoTarget) - info.length));
  if (gap) rows.push('');
  rows.push(...tail);
  const exit = hints.find(part => part?.[0] === 'esc');
  const tips = more ? [['enter', 'read more'], exit || ['esc', 'cancel'], ['pgup/dn', 'scroll']] : hints;
  const key = more ? 'enter more' : 'pgup/dn';
  const brief = [range, offset + 1 + '/' + info.length, ''].find(part => width(key + part) + 1 <= w);
  const footer = paging && !indicator ? t.sky(key) + (brief ? ' ' + t.muted(brief) : '') : shortcuts(t, w, tips);
  return chrome(t, g, header, [...blank(inset), ...rows], footer);
}
export const clamp = (x, lo, hi) => Math.max(lo, Math.min(x, hi));
export function setScroll(app, total, pageSize) {
  const maxScroll = Math.max(0, total - pageSize);
  Object.assign(app, { pageSize, maxScroll, scroll: clamp(app.scroll, 0, maxScroll) });
}
export const blank = n => Array(Math.max(0, n)).fill('');
export function pair(t, left, right, w, gap = 2) {
  if (!right || width(right) + gap + 4 > w) return t.clip(left, w);
  return pad(t.clip(left, w - width(right) - gap), w - width(right)) + right;
}
export const keys = (t, w, entries) =>
  entries.filter(Boolean).reduce((line, [k, v]) => {
    const next = line + (line ? '   ' : '') + t.sky(k) + ' ' + t.muted(v);
    return width(next) <= w ? next : line;
  }, '');
export function frameHeading(t, title, right, w) {
  const [label, count] = [t.iris(t.small) + ' ' + t.title(clean(title)), right ? ' ' + t.muted(clean(right)) : ''];
  return fit(label + ' ' + t.rule(w - width(label) - width(count) - 1) + count, w);
}
export function fieldRows(t, rows, w, breaks, portal = false, spaced = false) {
  const col = portal ? Math.max(...rows.map(([k]) => width(k))) + 3 : 16;
  const out = [];
  let prevHeading = false;
  for (const row of rows) {
    const [label, value] = row;
    if (row.length === 1) {
      if (out.length) out.push('');
      out.push(...(width(clean(label)) + 2 > w ? wrap(label, w).map(t.title) : [frameHeading(t, label, '', w)]));
      prevHeading = true;
      continue;
    }
    if (!isPresent(value) || value === '') continue;
    if (spaced && out.length && !prevHeading) out.push('');
    prevHeading = false;
    const [name, val] = [clean(label), typeof value === 'object' ? JSON.stringify(value) : String(value)];
    let ink = s => s;
    if (['simulation', 'funds check'].includes(label)) ink = value === 'passed' ? t.mint : t.gold;
    if (['balance', 'public balance'].includes(label) && /^[\d.]+ /.test(val)) ink = t.mint;
    const compact = !val.includes('\n') && width(name) + width(val) + 2 <= w;
    const wide = /^(address|from|to|circle|receipt|certificate|request ID|.* root)$/.test(label);
    const stack = width(name) >= col - 1 || w - col < 15 || (wide && width(val) > w - col);
    const left = w < 40 ? Number(compact) * (width(name) + 2) : stack ? 0 : col;
    if (breaks && (!left || ['from', 'amount', 'agent', 'receipt', 'unit price', 'request ID'].includes(name)))
      breaks.push(out.length);
    const exact = wide || ['message', 'call data', 'payload', 'arguments', 'value', 'pinned set'].includes(label);
    const lines = exact ? wrap(val, w - left, true) : prose(val, w - left);
    if (!left) out.push(...wrap(name, w).map(t.muted));
    lines.forEach((line, i) => out.push((left ? t.muted(pad(i ? '' : name, left)) : '') + ink(line)));
  }
  return out;
}
export { stateMark, agentBadge, optionRows, optionStart } from './workspace-state.js';
export const short = (text, head = 9, tail = 6, joiner = '…') => {
  const s = clean(text);
  return s.length > head + tail + joiner.length ? s.slice(0, head) + joiner + s.slice(-tail) : s;
};
export function middleClip(text, maxW, joiner = '…') {
  const s = clean(text);
  if (width(s) <= maxW) return s;
  const j = joiner || '…';
  const avail = maxW - width(j);
  if (avail < 2) return fit(s, Math.max(1, maxW));
  let tail = Math.max(1, Math.min(4, Math.floor(avail / 2)));
  let head = Math.max(1, avail - tail);
  let out = short(s, head, tail, j);
  while (width(out) > maxW && head + tail > 2) {
    if (head > tail) head--;
    else tail--;
    out = short(s, head, tail, j);
  }
  return width(out) <= maxW ? out : fit(s, Math.max(1, maxW));
}
export const brand = t => t.title((t.ascii ? '()' : t.star) + ' octra cli');
export function portalHeader(t, inner, { version = '', network = '' }) {
  const [tag, ver] = [network ? t.badge(' ' + clean(network) + ' ') : '', version ? t.muted('v' + clean(version)) : ''];
  const left = brand(t) + (tag ? '  ' + tag : '');
  if (width(left) > inner) return t.title('octra') + ' ' + tag;
  return width(left + ver) + 2 <= inner ? pad(left, inner - width(ver)) + ver : left;
}
export function appendFields(lines, breaks, render) {
  const [groups, start] = [[], lines.length];
  lines.push(...render(groups));
  for (const at of groups) breaks.push(start + at);
}
function portalContent(t, w, { subtitle, body = [], sections = [], fields = [], details }, breaks) {
  const lines = [];
  if (subtitle) lines.push(...prose(subtitle, w).map(t.muted));
  if (sections.length) {
    if (lines.length && w >= 46) lines.push('');
    sections.forEach(([heading, text], idx) => {
      if (idx) lines.push('');
      breaks.push(lines.length);
      lines.push(t.strong(t.title(clean(heading))));
      lines.push(...prose(text, w).map(t.bright));
    });
  }
  if (body.length && lines.length && w >= 46) lines.push('');
  for (const p of body) {
    if (!p && !lines.at(-1)) continue;
    const text = clean(p || '', true);
    const indent = text.match(/^\d+\. /)?.[0] || '';
    if (indent && lines.at(-1)) lines.push('');
    const rows = prose(text.slice(indent.length), w - indent.length);
    rows.forEach((s, i) => lines.push(t.bright((i ? space(indent.length) : indent) + s)));
  }
  for (const render of [details, fields.length && ((t, w, groups) => fieldRows(t, fields, w, groups, true))].filter(Boolean)) {
    if (lines.at(-1) && w >= 46) lines.push('');
    appendFields(lines, breaks, groups => render(t, w, groups));
  }
  return lines;
}
const portalPage = make => (state, t, w, h, metrics) => {
  if (!fitsScreen(w, h)) return resizeNotice(w, h);
  const [g, heading] = [geometry(w, h), clean(state.title)];
  const step = heading.match(/^setup [·.] step (\d+) of (\d+) [·.] (.*)$/);
  const title = step
    ? (g.inner >= 46 ? 'step ' + step[1] + ' of ' + step[2] + '  ' : step[1] + '/' + step[2] + '  ') + step[3]
    : heading;
  const breaks = [];
  const [lines, header] = [portalContent(t, g.inner, state, breaks), portalHeader(t, g.inner, state)];
  return page(t, g, { header, title, lines, breaks, scroll: state.scroll || 0, metrics, ...make(state, t, g, lines) });
};
export const portalSelectFrame = portalPage((state, t, g) => {
  const [options, escLabel] = [(state.choices || []).filter(Boolean), clean(state.escapeLabel || '')];
  if (state.reader)
    return { hints: Object.entries({ [t.keys]: 'scroll', 'pgup/dn': 'page', esc: escLabel || 'close', q: 'close' }) };
  const numbered = options.length <= 9;
  const menu = choicesLayout(t, options, state.index, g.inner, numbered);
  const [review, multi] = [Boolean(options[menu.index]?.review), options.length > 1];
  const esc = escLabel || (state.allowBack ? 'back' : 'cancel');
  const jump = multi && numbered && ['1-' + options.length, 'jump'];
  const hints = [multi && [t.keys, 'choose'], ['enter', 'select'], ['esc', esc], jump];
  const counter = multi && (!numbered || options.length + 5 > g.height);
  return { menu, review, hints, meta: counter ? menu.index + 1 + '/' + options.length : '' };
});
export const portalInputFrame = portalPage((state, t, { inner, height }, lines) => {
  const { defaultValue = '', inputState = field(), mask, error } = state;
  const label = clean(state.label || state.title);
  const hint = clean(state.placeholder || '') || (defaultValue && !mask ? clean(defaultValue) : '');
  const [lead, actions] = [t.bright(label) + ' ' + t.sky(t.arrow) + ' ', []];
  let prefix = lead;
  if (width(lead) + (state.review ? 5 : Math.max(12, Math.min(inner - 2, width(hint)))) > inner) {
    prefix = t.sky(t.arrow) + ' ';
    if (width(label) <= inner && height >= 7) actions.push(t.bright(label));
    else lines.unshift(...wrap(label, inner).map(t.bright));
  }
  if (defaultValue && !mask && width(hint) > inner - width(prefix)) lines.push(...wrap('default ' + hint, inner).map(t.muted));
  actions.push(prefix + inputLine(t, inputState, inner - width(prefix), hint, mask));
  if (height >= 8) actions.push(t.rule(inner));
  const esc = state.backToMenu ? 'back' : state.allowBack ? 'welcome' : 'cancel';
  const keys = { enter: state.review ? 'submit' : 'continue', esc, 'ctrl+u': 'clear' };
  const hints = Object.entries(state.review && !inputState.text ? { 'enter/esc': 'cancel' } : keys);
  return { actions, error, review: state.review && Boolean(inputState.text), hints };
});
export const portalWaitFrame = portalPage((state, t, g) => {
  const ink = (s, i) => (i ? '   ' : spinner(t, state.spin || 0) + '  ') + t.sky(s);
  const status = wrap(state.status || 'checking...', g.inner - 3).map(ink);
  const esc = state.allowBack ? 'funding' : 'pause setup';
  return { status, hints: state.busy ? [] : Object.entries({ esc, 'ctrl+c': 'pause setup' }) };
});
