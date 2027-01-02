import { stripVTControlCharacters } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
let segments = null;
const getSegments = () => (segments ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' }));
const wideBmp = /^[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3040-\ua4cf\uac00-\ud7a3\uf900-\ufaff]/u;
const wideForms = /^[\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/u;
const SAFE_WIDTH1_RE = /^[\x20-\x7e\u00b7\u2022\u2026\u2190-\u2193\u2500-\u257f\u25b8\u25c6\u25cb\u25cf\u25d0-\u25d3\u2713]*$/;
export const chars = s => (SAFE_WIDTH1_RE.test(s) ? s.split('') : Array.from(getSegments().segment(s), x => x.segment));
export const plain = text => {
  const s = String(text ?? '');
  return s.includes('\x1b') || s.includes('\x9b') ? stripVTControlCharacters(s) : s;
};
export function clean(text, multiline = false) {
  const raw = String(text ?? '');
  if (SAFE_WIDTH1_RE.test(raw)) return raw;
  const s = plain(raw).replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
  const str = s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  return multiline ? str : str.replace(/\n/g, ' ');
}
export function span(ch) {
  const n = ch.codePointAt(0);
  if (ch.length === 1 && n < 127) return n < 32 ? 0 : 1;
  if (ch.length === 1 && SAFE_WIDTH1_RE.test(ch)) return 1;
  if (/^[\p{Mark}\p{Cf}]+$/u.test(ch)) return 0;
  if (/\p{Emoji_Presentation}|\uFE0F|\u20E3/u.test(ch)) return 2;
  return wideBmp.test(ch) || wideForms.test(ch) ? 2 : 1;
}
export function width(text) {
  const str = plain(text);
  if (SAFE_WIDTH1_RE.test(str)) return str.length;
  let total = 0;
  for (const { segment } of getSegments().segment(str)) total += span(segment);
  return total;
}
export const space = n => ' '.repeat(Math.max(0, n));
export const pad = (line, w) => line + space(w - width(line));
export const center = (line, w) => space(Math.floor((w - width(line)) / 2)) + line;
export function fit(line, w, suffix = '') {
  if (w < 1) return '';
  if (width(line) <= w) return line;
  if (width(suffix) > w) suffix = '';
  const limit = w - width(suffix);
  let [result, col] = ['', 0];
  outer: for (const part of String(line).split(/(\x1b\[[\d;]*m)/))
    if (part.startsWith('\x1b')) result += part;
    else
      for (const ch of chars(part)) {
        if ((col += span(ch)) > limit) break outer;
        result += ch;
      }
  return result + (result.includes('\x1b') ? '\x1b[0m' : '') + suffix;
}
export function wrap(text, w, exact = false) {
  w = Math.max(2, w);
  const out = [];
  for (const line of clean(text, true).split('\n')) {
    if (width(line) <= w) {
      out.push(line);
      continue;
    }
    let [row, size] = ['', 0];
    const flush = (trim = false) => {
      if (!trim || row.trim()) out.push(trim ? row.trimEnd() : row);
      [row, size] = ['', 0];
    };
    for (const token of exact ? [line] : line.split(/(\s+)/)) {
      const len = width(token);
      if (!exact && size && size + len > w) {
        flush(true);
        if (!token.trim()) continue;
      }
      for (const ch of len <= w ? [token] : chars(token)) {
        const inc = len <= w ? len : span(ch);
        if (size + inc > w) flush();
        row += ch;
        size += inc;
      }
    }
    if (row || !line) out.push(row);
  }
  return out;
}
export const field = (value = '') => ({ text: String(value), pos: String(value).length });
export function edit(f, key) {
  const [left, right] = [f.text.slice(0, f.pos), f.text.slice(f.pos)];
  const { name } = key;
  const isSimpleAscii = c => c >= 0x20 && c < 0x7f;
  const prev = () => {
    if (!f.pos) return 0;
    return isSimpleAscii(left.charCodeAt(f.pos - 1)) ? 1 : chars(left.slice(Math.max(0, f.pos - 32))).at(-1)?.length || 0;
  };
  const next = () => {
    if (!right.length) return 0;
    const ok = isSimpleAscii(right.charCodeAt(0)) && (right.length === 1 || isSimpleAscii(right.charCodeAt(1)));
    return ok ? 1 : chars(right.slice(0, 32))[0]?.length || 0;
  };
  const word = () => right.match(/^\s*\S+/)?.[0].length || 0;
  const replace = (a, b) => Object.assign(f, { text: a + b, pos: a.length });
  if (key.text !== null && key.text !== undefined) replace(left + key.text, right);
  else if (name === 'up' || name === 'down') {
    const start = left.lastIndexOf('\n') + 1;
    const [col, end] = [chars(left.slice(start)).length, name === 'up' ? start - 1 : f.text.indexOf('\n', f.pos)];
    if (end < 0) return false;
    const dest = name === 'up' ? left.slice(0, end).lastIndexOf('\n') + 1 : end + 1;
    f.pos = dest + chars(f.text.slice(dest).split('\n', 1)[0]).slice(0, col).join('').length;
  } else if (name === 'left') f.pos -= prev();
  else if (name === 'right') f.pos += next();
  else if (name === 'wordleft') f.pos = left.replace(/\S+\s*$/, '').length;
  else if (name === 'wordright') f.pos += word();
  else if (name === 'home') f.pos = 0;
  else if (name === 'end') f.pos = f.text.length;
  else if (name === 'backspace') replace(left.slice(0, f.pos - prev()), right);
  else if (name === 'delete') replace(left, right.slice(next()));
  else if (name === 'clear') replace('', right);
  else if (name === 'word') replace(left.replace(/\S*\s*$/, ''), right);
  else if (name === 'worddelete') replace(left, right.slice(word()));
  else return false;
  return true;
}
export const CURSOR = '\x00';
export function inputLine(t, f, w, hint = '', masked = false) {
  const display = text => (masked ? t.mask.repeat(chars(text).length) : clean(text));
  let left = display(f.text.slice(0, f.pos));
  const right = display(f.text.slice(f.pos));
  const limit = Math.max(0, w - Math.max(1, Math.min(width(right), Math.floor(w / 3))));
  if (width(left) > limit) {
    const [tail, marker] = [chars(left).reverse(), limit >= width(t.more) + 2 ? t.more : ''];
    let [size, start] = [width(marker), 0];
    while (start < tail.length && (size += span(tail[start])) <= limit) start++;
    left = t.muted(marker) + tail.slice(0, start).reverse().join('');
  }
  return left + CURSOR + (f.text ? t.clip(right, w - width(left)) : t.muted(t.clip(hint, w)));
}
export function inputRows(t, f, w, height, hint = '') {
  if (!f.text) return [inputLine(t, f, w, hint)];
  const rows = wrap(clean(f.text.slice(0, f.pos), true), w, true);
  let line = rows.pop() || '';
  const after = clean(f.text.slice(f.pos), true);
  if (width(line) + (span(chars(after.split('\n', 1)[0])[0] || ' ') || 1) > w) {
    rows.push(line);
    line = '';
  }
  const cursor = rows.length;
  let size = width(line);
  line += CURSOR;
  for (const ch of chars(after)) {
    const n = span(ch);
    if (ch === '\n' || size + n > w) {
      rows.push(line);
      [line, size] = ['', 0];
      if (ch === '\n') continue;
    }
    line += ch;
    size += n;
  }
  rows.push(line);
  const start = Math.max(0, Math.min(cursor - Math.floor(height / 2), rows.length - height));
  return rows.slice(start, start + height);
}
const [KEYS, ALT_KEYS] = [{}, {}];
const bind = (target, prefix, codes, names) =>
  codes.split(' ').forEach((code, i) => (target[prefix + code] = names.split(' ')[i]));
bind(KEYS, '\x1b[', 'A B C D Z H F 1~ 4~ 3~ 5~ 6~', 'up down right left backtab home end home end delete pageup pagedown');
for (const mod of ['1;3', '1;5', '1;9', '5']) bind(KEYS, '\x1b[' + mod, 'C D', 'wordright wordleft');
for (const mod of [2, 3, 9]) bind(KEYS, '\x1b[1;' + mod, 'A B', 'agentprev agentnext');
bind(KEYS, '\x1b[', '1;5A 1;5B 3;3~ 3;5~', 'wheelup wheeldown worddelete worddelete');
const ctrl = [1, 5, 3, 4, 11, 20, 7, 15, 14, 12, 21, 23, 25, 127, 8, 13, 10, 9, 27].map(c => String.fromCharCode(c)).join(' ');
const controls = 'home end interrupt eof find togglemouse context zoom newchat redraw clear word copyaddr';
bind(KEYS, '', ctrl, controls + ' backspace backspace enter linefeed tab esc');
bind(ALT_KEYS, '', '\r b B f F d D \x7f \b', 'linefeed wordleft wordleft wordright wordright worddelete worddelete word word');
export function readKeys(emit, { clicks = false } = {}) {
  const decoder = new StringDecoder('utf8');
  let pending = '',
    timer,
    stopped = false;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    pending = '';
  };
  function consume(length, name, extra) {
    pending = pending.slice(length);
    if (name) emit({ name, ...extra });
  }
  const timeout = () => {
    consume(pending.length, pending === '\x1b' || /^\x1b\x1b/.test(pending) ? 'esc' : null);
  };
  function mouse([seq, button, x, y, action]) {
    const btn = Number(button);
    if (clicks && btn === 0 && action === 'M') return consume(seq.length, 'click', { x: Number(x) - 1, y: Number(y) - 1 });
    consume(seq.length, btn === 64 ? 'wheelup' : btn === 65 ? 'wheeldown' : null);
  }
  function feed(chunk) {
    if (stopped) return;
    clearTimeout(timer);
    pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    while (pending && !stopped)
      if (pending.startsWith('\x1b[200~')) {
        const end = pending.indexOf('\x1b[201~', 6);
        if (end < 0) return;
        consume(end + 6, 'paste', { text: pending.slice(6, end) });
      } else if (pending[0] === '\x1b') {
        if (/^\x1b\x1b(?:\[|O)?$/.test(pending) || /^\x1b\[<[0-9;]*$/.test(pending)) {
          timer = setTimeout(timeout, 45);
          return;
        }
        const [dbl, click] = [pending.match(/^\x1b\x1b(?:\[|O)([AB])/), pending.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/)];
        const seq = pending.match(/^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[A-Z])/)?.[0];
        if (dbl) consume(4, dbl[1] === 'A' ? 'agentprev' : 'agentnext');
        else if (click) mouse(click);
        else if (seq) consume(seq.length, KEYS[seq.replace('\x1bO', '\x1b[')]);
        else if (/^\x1b(?:\[[0-?]*[ -/]*|O)?$/.test(pending)) {
          timer = setTimeout(timeout, 45);
          return;
        } else consume(2, ALT_KEYS[pending[1]]);
      } else {
        const text = pending.match(/^[^\x00-\x1f\x7f]+/)?.[0];
        if (text) consume(text.length, 'text', { text });
        else consume(pending.startsWith('\r\n') ? 2 : 1, KEYS[pending[0]]);
      }
  }
  return { feed, stop };
}
export async function withSaveProgress(operation, enabled = true, stream = process.stderr) {
  if (!enabled || !stream.isTTY || process.env.TERM === 'dumb') return operation();
  let w = 0;
  const show = label => {
    const s = label.slice(0, Math.max(0, (stream.columns || 80) - 1));
    stream.write('\r' + s.padEnd(w) + '\r');
    w = s.length;
  };
  try {
    show('octra  waiting for circle confirmation');
    return await operation(({ stage, confirmed, part, total }) =>
      show('octra  ' + confirmed + ' confirmed  ' + (stage === 'chunk' ? 'part ' + part + '/' + total : 'verifying'))
    );
  } finally {
    show('');
  }
}
export function editLine(input, key, multiline = false) {
  if (!multiline && key.name === 'paste') key = { ...key, text: key.text.replace(/\r?\n$/, '') };
  if (!multiline && /[\r\n]/.test(key.text || '')) return 'paste one line at a time';
  return edit(input, key) ? '' : null;
}
export function inputValue(f, { mask, exact, defaultValue = '', optional, validate }) {
  const value = (mask || exact ? f.text : f.text.trim()) || defaultValue;
  return { value, error: !value && !optional ? 'a value is required' : validate?.(value) || '' };
}
export function reviewNext(m, review) {
  const max = m.lastPage ?? m.maxScroll;
  if (!review || !(m.scroll < max)) return false;
  m.scroll = Math.min(max, m.scroll + Math.max(1, m.pageSize - 1));
  return true;
}
