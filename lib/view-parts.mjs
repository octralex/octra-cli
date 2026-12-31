import { prose } from './screen-layout.mjs';
import { getAgentModel, shortModelName } from './models.mjs';
import { clean, fit, pad, width, wrap } from './terminal.mjs';
import { connected } from './workspace.mjs';

export const clamp = (x, lo, hi) => Math.max(lo, Math.min(x, hi));
export const blank = n => Array(Math.max(0, n)).fill('');
export function pair(t, left, right, w, gap = 2) {
  if (!right || width(right) + gap + 4 > w) return t.clip(left, w);
  return pad(t.clip(left, w - width(right) - gap), w - width(right)) + right;
}
export function keys(t, w, entries) {
  let line = '';
  for (const [key, label] of entries.filter(Boolean)) {
    const bit = t.sky(key) + ' ' + t.muted(label);
    if (width(line) + (line ? 3 : 0) + width(bit) <= w) line += (line ? '   ' : '') + bit;
  }
  return line;
}
export function frameHeading(t, title, right, w) {
  const label = t.iris(t.small) + ' ' + t.title(clean(title));
  const count = right ? ' ' + t.muted(clean(right)) : '';
  return fit(label + ' ' + t.rule(w - width(label) - width(count) - 1) + count, w);
}

export function fieldRows(t, rows, w, breaks) {
  const out = [];
  for (const row of rows) {
    const [label, value] = row;
    if (row.length === 1) {
      if (out.length) out.push('');
      if (width(clean(label)) + 2 > w) out.push(...wrap(label, w).map(t.title));
      else out.push(frameHeading(t, label, '', w));
      continue;
    }
    if (value == null || value === '') continue;
    const name = clean(label);
    const val = typeof value === 'object' ? JSON.stringify(value) : String(value);
    const ink = ['simulation', 'funds check'].includes(label) ? (value === 'passed' ? t.mint : t.gold) :
      ['balance', 'public balance'].includes(label) && /^[\d.]+ /.test(val) ? t.mint : s => s;
    const compact = !val.includes('\n') && width(name) + width(val) + 2 <= w;
    const wide = ['address', 'from', 'to', 'circle', 'receipt', 'certificate', 'request ID', 'graph root', 'model root', 'program root', 'executor root'].includes(label);
    const left = w < 40 ? (compact ? width(name) + 2 : 0) : width(name) >= 15 || (wide && width(val) > w - 16) ? 0 : 16;
    if (breaks && (!left || ['from', 'amount', 'agent', 'receipt', 'unit price', 'request ID'].includes(name))) breaks.push(out.length);
    const exact = ['address', 'from', 'to', 'circle', 'message', 'call data', 'payload', 'receipt', 'arguments', 'value', 'graph root', 'model root', 'program root', 'executor root', 'pinned set', 'request ID', 'certificate'].includes(label);
    const lines = exact ? wrap(val, w - left, true) : prose(val, w - left);
    if (!left) out.push(...wrap(name, w).map(t.muted));
    lines.forEach((line, i) => out.push((left ? t.muted(pad(i ? '' : name, left)) : '') + ink(line)));
  }
  return out;
}

export function stateMark(t, a, working = false) {
  if (working) return t.gold(t.half);
  if (a.checking) return t.muted(t.dot);
  if (connected(a)) return t.mint(t.mark);
  return a.installed ? t.gold(t.half) : t.muted(t.star);
}

export function agentBadge(app, t, a) {
  if (app.runs.has(a.id)) return t.gold('working');
  if (a.checking) return t.muted('checking');
  if (a.comingSoon) return a.installed ? t.sky('preview') : t.muted('coming soon');
  if (a.modelRoute && !a.installed) return t.muted('/model local');
  if (!a.installed) return t.muted('install');
  if (!a.authenticated) return t.gold('sign in');
  const m = shortModelName(a.id, getAgentModel(a.id, app));
  if (app.activeAgent === a.id) return t.gold(m || 'active');
  return a.wired ? t.mint(m || 'ready') : t.sky('chat only');
}

export const optionStart = (idx, size, total) => clamp(idx - Math.floor(size / 2), 0, total - size);

export function optionRows(t, items, idx, w, h) {
  if (h < 1) return [];
  if (!items.length) return [t.muted('no matches')];
  const size = Math.min(items.length, h);
  const start = optionStart(idx, size, items.length);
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
