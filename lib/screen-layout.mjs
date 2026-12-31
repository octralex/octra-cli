import { clean, fit, pad, space, width, wrap } from './terminal.mjs';

export const marginFor = w => w >= 100 ? 3 : w >= 38 ? 2 : 1;
export const fitsScreen = (w, h) => w >= 20 && h >= 7;
export const resizeNotice = (w, h) => {
  const lines = [w < 16 ? 'min 21x7' : 'resize to 21 x 7', 'ctrl+c  quit'];
  return Array.from({ length: h }, (_, i) => fit(lines[i] || '', w));
};
const clamp = (v, max) => Math.max(0, Math.min(v || 0, max));

export function geometry(w, h) {
  const margin = marginFor(w);
  const inner = w - 2 * margin;
  const rim = Number(h >= 27);
  const edge = rim + (h >= 12 ? 2 : 1);
  const room = h - 2 * edge;
  const inset = Number(h >= 20);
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
    const preferred = items.filter(([k]) => ['enter', 'esc', 'tab', t.keys, t.tabs].includes(k));
    if (preferred.length > 1 && preferred.some(([k]) => k === 'enter')) {
      const concise = preferred.map(([k, label]) => [k, k === 'enter' ? label : '']);
      const bare = preferred.map(([k]) => [k]);
      const minimal = bare.filter(([k]) => ['enter', 'esc'].includes(k));
      const compact = [preferred, concise, bare, minimal].find(bits => fits(bits, gap));
      if (compact) return compact.map(([k, v]) => t.title(k) + (v ? ' ' + t.muted(v) : '')).join(space(gap));
    }
  }
  const kept = [];
  const esc = items.find(([k]) => k === 'esc');
  for (const item of items) {
    const add = [...kept, item];
    if (esc && !add.includes(esc)) add.push(esc);
    if (fits(add, gap)) kept.push(item);
    else if (!kept.length && esc && item !== esc && fits([[item[0]], ['esc']], gap)) {
      if (fits([item, ['esc']], gap)) kept.push(item);
      else kept.push([item[0]]);
    } else if (item === esc && fits([...kept, ['esc']], gap)) kept.push(['esc']);
  }
  return kept.map(([key, name]) => t.title(key) + (name ? ' ' + t.muted(name) : '')).join(space(gap));
}

export function chrome(t, g, header, body, footer) {
  const { h, rim, edge, inner, margin } = g;
  const outside = space(margin);
  const rail = edge - rim === 2 ? t.rule(inner) : '';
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

export function choicesLayout(t, items, selected, w, numbered = false) {
  const index = clamp(selected, items.length - 1);
  const labels = items.map((item, i) => {
    const prefix = numbered ? String(i + 1).padStart(String(items.length).length) + '  ' : '';
    return prefix + clean(item.label);
  });
  const col = Math.max(0, ...labels.map(width)) + 5;
  const inline = items.every(o => !o.hint || col + width(clean(o.hint)) <= w);
  const notes = items.map((o, i) => [
    width(labels[i]) + 2 > w && o.label, !inline && o.hint, o.note
  ].filter(Boolean).flatMap(s => wrap(s, w).map(t.muted)));
  const rows = items.map((o, i) => {
    const on = i === index;
    const label = (on ? t.arrow : ' ') + ' ' + labels[i];
    const line = inline && o.hint ? pad(label, col) + t.muted(clean(o.hint)) : t.clip(label, w);
    return on ? t.focus(pad(line, w)) : o.danger ? t.rose(line) : line;
  });
  return { index, rows, note: notes[index] || [], reserve: Math.max(0, ...notes.map(n => n.length)) };
}

export function page(t, g, {
  header, title, meta = '', lines = [], before = [], actions = [], menu, hints = [], review = false,
  scroll = 0, metrics = {}, breaks = [], error = '', status = []
}) {
  const { inner: w, height: h, inset } = g;
  const rows = [];
  const heading = clean(title).replace(/^(.{0,60}) {2}\/ {2}/, '$1 / ');
  const label = t.small + ' ' + heading;
  const side = clean(meta);
  const withMeta = side && width(label + side) + 3 <= w;
  rows.push(withMeta ? pad(t.title(label), w - width(side)) + t.muted(side) : t.title(t.clip(label, w)));
  rows.push(...before);
  const capacity = Math.max(1, h - rows.length);
  const info = width(label) > w ? [...wrap(heading, w).map(t.title), ...lines] : [...lines];
  const tail = [];
  let reservation = 0, infoTarget = info.length;
  if (menu) {
    const { index, rows: options, reserve, note } = menu;
    const context = info.length + reserve + Number(Boolean(info.length && reserve));
    const limit = menu.keepTogether ? capacity : Math.max(1, capacity - Math.min(context, Math.max(4, Math.floor(capacity / 3))));
    const size = Math.min(options.length, limit);
    const start = clamp(index - Math.floor(size / 2), options.length - size);
    const spaced = size === options.length && !error && capacity >= size * 2 - 1 + info.length + reserve + Number(reserve > 0) + 1;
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
  } else {
    tail.push(...actions);
  }
  if (error) {
    const issue = wrap('! ' + clean(error), w).map(t.rose);
    if (tail.length + issue.length + (info.length ? 1 : 0) < capacity) tail.push(...issue);
    else info.unshift(...issue);
  }
  if (status.length) {
    const n = Math.max(1, Math.min(3, Math.floor(capacity / 3)));
    if (status.length > n) {
      tail.push(t.clip(status[0], w));
      info.push(...status.slice(1));
    } else tail.push(...status);
  }
  const left = capacity - tail.length - reservation;
  if (!error && !status.length) {
    const offset = info.length - lines.length;
    for (let i = breaks.length - 1; i >= 0 && left > info.length + 2; i--) {
      const at = offset + breaks[i];
      if (info[at] && info[at - 1]) info.splice(at, 0, '');
    }
  }
  infoTarget = Math.max(info.length, infoTarget);
  const gap = tail.length && left > infoTarget && h >= 9 ? 1 : 0;
  const lead = left - gap > infoTarget && h >= 12 ? 1 : 0;
  const paging = info.length > left;
  const indicator = paging && left > 1;
  const available = Math.max(1, left - Number(indicator) - gap - lead);
  const max = Math.max(0, info.length - available);
  const offset = clamp(scroll, max);
  Object.assign(metrics, { scroll: offset, lastPage: max, pageStep: Math.max(1, available - 1), pageSize: available });
  if (lead) rows.push('');
  rows.push(...info.slice(offset, offset + available));
  const more = review && offset < max;
  const range = (offset + 1) + '-' + Math.min(info.length, offset + available) + '/' + info.length;
  if (indicator) {
    const key = 'pgup/dn';
    rows.push(width(key + range) + 2 <= w ? pad(t.sky(key), w - width(range)) + t.muted(range) : t.sky(key));
  }
  if (!paging && infoTarget > info.length) rows.push(...Array(Math.min(left - gap - lead, infoTarget) - info.length).fill(''));
  if (gap) rows.push('');
  rows.push(...tail);
  const exit = hints.find(part => part && part[0] === 'esc');
  const tips = more ? [['enter', 'read more'], exit || ['esc', 'cancel'], ['pgup/dn', 'scroll']] : hints;
  const key = more ? 'enter more' : 'pgup/dn';
  const compact = offset + 1 + '/' + info.length;
  const brief = [range, compact, ''].find(part => width(key + part) + 1 <= w);
  const footer = paging && !indicator ? t.sky(key) + (brief ? ' ' + t.muted(brief) : '') : shortcuts(t, w, tips);
  return chrome(t, g, header, [...Array(inset).fill(''), ...rows], footer);
}
