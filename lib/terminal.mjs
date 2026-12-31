import { stripVTControlCharacters } from 'node:util';
import { StringDecoder } from 'node:string_decoder';

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const chars = s => /^[\x20-\x7e]*$/.test(s) ? s.split('') : Array.from(segments.segment(s), x => x.segment);
export const plain = text => stripVTControlCharacters(String(text ?? ''));
export function clean(text, multiline = false) {
  const str = plain(text).replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  return multiline ? str : str.replace(/\n/g, ' ');
}

export async function withSaveProgress(operation, enabled = true, stream = process.stderr) {
  if (!enabled || !stream.isTTY || process.env.TERM === 'dumb') return operation();
  let width = 0;
  const show = label => {
    const s = label.slice(0, Math.max(0, (stream.columns || 80) - 1));
    stream.write('\r' + s.padEnd(width) + '\r');
    width = s.length;
  };
  try {
    show('octra  waiting for circle confirmation');
    return await operation(({ stage, confirmed, part, total }) => {
      const label = stage === 'chunk' ? 'part ' + part + '/' + total : 'verifying';
      show('octra  ' + confirmed + ' confirmed  ' + label);
    });
  } finally { show(''); }
}

function span(ch) {
  const n = ch.codePointAt(0);
  if (n < 127) return n < 32 ? 0 : 1;
  if (/^[\p{Mark}\p{Cf}]+$/u.test(ch)) return 0;
  if (/\p{Emoji_Presentation}|\uFE0F|\u20E3/u.test(ch)) return 2;
  return n >= 0x1100 && (n <= 0x115f || n === 0x2329 || n === 0x232a ||
    (n >= 0x2e80 && n <= 0xa4cf && n !== 0x303f) || (n >= 0xac00 && n <= 0xd7a3) ||
    (n >= 0xf900 && n <= 0xfaff) || (n >= 0xfe10 && n <= 0xfe19) ||
    (n >= 0xfe30 && n <= 0xfe6f) || (n >= 0xff01 && n <= 0xff60) ||
    (n >= 0xffe0 && n <= 0xffe6) || (n >= 0x1b000 && n <= 0x1b2ff) ||
    (n >= 0x20000 && n <= 0x3fffd)) ? 2 : 1;
}

export function width(text) {
  const str = plain(text);
  return /^[\x20-\x7e]*$/.test(str) ? str.length : chars(str).reduce((n, ch) => n + span(ch), 0);
}

export const space = n => ' '.repeat(Math.max(0, n));
export const pad = (line, w) => line + space(w - width(line));
export const center = (line, w) => space(Math.floor((w - width(line)) / 2)) + line;

export function fit(line, w, suffix = '') {
  if (w < 1) return '';
  if (width(line) <= w) return line;
  if (width(suffix) > w) suffix = '';
  const limit = w - width(suffix);
  let result = '', col = 0;
  outer: for (const part of String(line).split(/(\x1b\[[\d;]*m)/)) {
    if (part.startsWith('\x1b')) { result += part; continue; }
    for (const ch of chars(part)) {
      col += span(ch);
      if (col > limit) break outer;
      result += ch;
    }
  }
  return result + (result.includes('\x1b') ? '\x1b[0m' : '') + suffix;
}

export function wrap(text, w, exact = false) {
  w = Math.max(2, w);
  const out = [];
  for (const line of clean(text, true).split('\n')) {
    if (width(line) <= w) { out.push(line); continue; }
    let row = '', size = 0;
    for (const token of exact ? [line] : line.split(/(\s+)/)) {
      const len = width(token);
      if (!exact && size && size + len > w) {
        if (row.trim()) out.push(row.trimEnd());
        row = ''; size = 0;
        if (!token.trim()) continue;
      }
      if (len <= w) { row += token; size += len; continue; }
      for (const ch of chars(token)) {
        const inc = span(ch);
        if (size + inc > w) { out.push(row); row = ''; size = 0; }
        row += ch; size += inc;
      }
    }
    if (row || !line) out.push(row);
  }
  return out;
}

const inks = {
  blue:                   ['0;0;219',    20,   34],
  paper:                  ['255;255;255',231,  97],
  black:                  ['17;17;24',   16,   30],
  focus:                  ['255;255;0',  226,  93],
  green:                  ['106;246;85', 83,   92],
  dim:                    ['184;191;255',147,  37],
  rule:                   ['112;127;245',69,   94],
  alert:                  ['255;165;144',217,  91],
  greenOnWhite:           ['0;104;47',   22,   32],
  dimOnWhite:             ['69;75;112',  60,   90],
  ruleOnWhite:            ['147;154;205',103,  90],
  alertOnWhite:           ['160;38;14',  124,  31],
  ice:                    ['209;222;255',189,  97],
  rim:                    ['152;178;255',111,  96],
  shadow:                 ['89;113;243', 69,   94],
  fringe:                 ['46;57;232',  63,   94],
  blueOnDark:             ['148;172;255',111,  94]
};

export function theme(env = process.env, tty = process.stdout.isTTY, fullScreen = false) {
  const dumb = env.TERM === 'dumb';
  const ascii = dumb || env.OCTRA_ASCII === '1' || /^(C|POSIX)$/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '');
  const mode = env.OCTRA_THEME?.toLowerCase();
  const nativeLight = /^(7|1[0-5])$/.test(env.COLORFGBG?.split(';').at(-1));
  const branded = fullScreen && !['light', 'dark', 'terminal'].includes(mode);
  const light = mode === 'light' || (!branded && mode !== 'dark' && nativeLight);
  const depth = !tty || dumb || 'NO_COLOR' in env || env.FORCE_COLOR === '0' ? 0 :
    /truecolor|24bit/i.test(env.COLORTERM) || /direct/i.test(env.TERM) ? 24 : env.TERM?.includes('256color') ? 8 : 4;
  const channel = (name, bg = false) => {
    const [rgb, index, basic] = inks[name];
    return depth === 24 ? (bg ? '48;2;' : '38;2;') + rgb :
      depth === 8 ? (bg ? '48;5;' : '38;5;') + index : String(basic + (bg ? 10 : 0));
  };
  const pair = (fg, bg) => channel(fg) + ';' + channel(bg, true);
  const base = !depth || !fullScreen ? '' : branded ? pair('paper', 'blue') :
    mode === 'light' ? pair('black', 'paper') : '';
  const t = {
    ascii, light, depth, branded: Boolean(depth && branded),
    surface: base ? '\x1b[0;' + base + 'm' : '',
    eraseBackground: /^xterm(?:-|$)/.test(env.TERM || '') && !env.TMUX && !env.STY,
    motion: !dumb && env.OCTRA_REDUCED_MOTION !== '1',
    star: ascii ? 'o' : '○', small: ascii ? '+' : '◆', dot: ascii ? '.' : '·',
    arrow: ascii ? '>' : '▸', next: ascii ? '->' : '→', more: ascii ? '...' : '…',
    lineChar: ascii ? '-' : '─', bar: ascii ? '|' : '│', mask: ascii ? '*' : '•',
    tick: ascii ? '+' : '✓', mark: ascii ? '*' : '●', half: ascii ? '~' : '◐',
    up: ascii ? '^' : '↑', down: ascii ? 'v' : '↓',
    keys: ascii ? 'up/down' : '↑↓', tabs: ascii ? 'left/right' : '←→', reset: depth ? '\x1b[0m' : ''
  };
  const style = code => value => !depth || !value ? String(value ?? '') : '\x1b[' + code + 'm' + value + t.reset;
  const ink = (key, bold = false) => style((bold ? '1;' : '') + channel(key));
  const accent = light ? 'blue' : 'focus';
  t.strong = style(1);
  t.title = ink(accent, true);
  t.bright = base ? ink(light ? 'black' : 'paper') : s => s;
  t.mint = ink(light ? 'greenOnWhite' : 'green');
  t.rose = ink(light ? 'alertOnWhite' : 'alert');
  t.gold = t.sky = ink(accent);
  t.iris = ink(light ? 'blue' : branded ? 'focus' : 'blueOnDark');
  t.muted = ink(light ? 'dimOnWhite' : 'dim');
  t.line = ink(light ? 'ruleOnWhite' : 'rule');
  const ring = light ? ['paper', 'blue', 'fringe', 'shadow', 'rim', 'ice'] :
    ['blue', 'paper', 'ice', 'rim', 'shadow', 'fringe'];
  t.ringInk = (fg, bg) => {
    if (!depth) return '';
    const codes = [];
    if (fg != null) codes.push(channel(ring[fg]));
    if (bg != null) codes.push(!bg && !base ? '49' : channel(ring[bg], true));
    return '\x1b[' + codes.join(';') + 'm';
  };
  t.focus = s => depth ? style('1;' + pair('blue', 'focus'))(plain(s)) : s;
  t.badge = s => depth ? style(light ? pair('paper', 'blue') : pair('blue', 'paper'))(plain(s)) : s;
  t.active = s => depth ? t.focus(' ' + s + ' ') : '[' + s + ']';
  t.rule = n => t.line(t.lineChar.repeat(Math.max(0, n)));
  t.clip = (s, n) => fit(s, n, t.more);
  t.join = parts => parts.filter(Boolean).join(t.muted(' ' + t.dot + ' '));
  return t;
}
export const screenTheme = () => theme(process.env, process.stdout.isTTY, true);
export const canDraw = () => Boolean(process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb');
export const columns = () => Math.max(1, (process.stdout.columns || 80) - 1);
export const field = (value = '') => ({ text: String(value), pos: String(value).length });

export function edit(f, key) {
  const left = f.text.slice(0, f.pos), right = f.text.slice(f.pos);
  const prev = () => chars(left).at(-1)?.length || 0;
  const next = () => chars(right)[0]?.length || 0;
  if (key.text != null) {
    f.text = left + key.text + right;
    f.pos += key.text.length;
  } else switch (key.name) {
    case 'up':
    case 'down': {
      const start = left.lastIndexOf('\n') + 1;
      const col = chars(left.slice(start)).length;
      const end = key.name === 'up' ? start - 1 : f.text.indexOf('\n', f.pos);
      if (end < 0) return false;
      const dest = key.name === 'up' ? left.slice(0, end).lastIndexOf('\n') + 1 : end + 1;
      const line = f.text.slice(dest).split('\n', 1)[0];
      f.pos = dest + chars(line).slice(0, col).join('').length;
      break;
    }
    case 'left': f.pos -= prev(); break;
    case 'right': f.pos += next(); break;
    case 'wordleft': f.pos = left.replace(/\S+\s*$/, '').length; break;
    case 'wordright': {
      const m = right.match(/^\s*\S+/);
      if (m) f.pos += m[0].length;
      break;
    }
    case 'home': f.pos = 0; break;
    case 'end': f.pos = f.text.length; break;
    case 'backspace': f.pos -= prev(); f.text = left.slice(0, f.pos) + right; break;
    case 'delete': f.text = left + right.slice(next()); break;
    case 'clear': f.text = right; f.pos = 0; break;
    case 'word': {
      const str = left.replace(/\S*\s*$/, '');
      f.text = str + right; f.pos = str.length; break;
    }
    case 'worddelete': {
      const m = right.match(/^\s*\S+/);
      if (m) f.text = left + right.slice(m[0].length);
      break;
    }
    default: return false;
  }
  return true;
}

export const CURSOR = '\x00';
export function inputLine(t, f, w, hint = '', masked = false) {
  const display = text => masked ? t.mask.repeat(chars(text).length) : clean(text);
  let left = display(f.text.slice(0, f.pos));
  const right = display(f.text.slice(f.pos));
  const room = Math.max(1, Math.min(width(right), Math.floor(w / 3)));
  const limit = Math.max(0, w - room);
  if (width(left) > limit) {
    const tail = chars(left).reverse();
    const marker = limit >= width(t.more) + 2 ? t.more : '';
    let size = width(marker), start = 0;
    while (start < tail.length && (size += span(tail[start])) <= limit) start++;
    left = t.muted(marker) + tail.slice(0, start).reverse().join('');
  }
  return left + CURSOR + (f.text ? t.clip(right, w - width(left)) : t.muted(t.clip(hint, w)));
}

export function inputRows(t, f, w, height, hint = '') {
  if (!f.text) return [inputLine(t, f, w, hint)];
  const before = clean(f.text.slice(0, f.pos), true);
  const after = clean(f.text.slice(f.pos), true);
  const rows = wrap(before, w, true);
  let line = rows.pop() || '';
  const first = after.split('\n', 1)[0];
  if (width(line) + (span(chars(first)[0] || ' ') || 1) > w) {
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
      line = ''; size = 0;
      if (ch === '\n') continue;
    }
    line += ch;
    size += n;
  }
  rows.push(line);
  const start = Math.max(0, Math.min(cursor - Math.floor(height / 2), rows.length - height));
  return rows.slice(start, start + height);
}

const KEYS = {
  '\x1b[A': 'up', '\x1b[B': 'down', '\x1b[C': 'right', '\x1b[D': 'left',
  '\x1b[1;3D': 'wordleft', '\x1b[1;5D': 'wordleft', '\x1b[1;9D': 'wordleft', '\x1b[5D': 'wordleft',
  '\x1b[1;3C': 'wordright', '\x1b[1;5C': 'wordright', '\x1b[1;9C': 'wordright', '\x1b[5C': 'wordright',
  '\x1b[1;2A': 'agentprev', '\x1b[1;3A': 'agentprev', '\x1b[1;9A': 'agentprev', '\x1b[1;5A': 'wheelup',
  '\x1b[1;2B': 'agentnext', '\x1b[1;3B': 'agentnext', '\x1b[1;9B': 'agentnext', '\x1b[1;5B': 'wheeldown',
  '\x1b[3;3~': 'worddelete', '\x1b[3;5~': 'worddelete',
  '\x1b[Z': 'backtab', '\x1b[H': 'home', '\x1b[F': 'end', '\x1b[1~': 'home',
  '\x1b[4~': 'end', '\x1b[3~': 'delete', '\x1b[5~': 'pageup', '\x1b[6~': 'pagedown',
  '\x01': 'home', '\x05': 'end', '\x03': 'interrupt', '\x04': 'eof', '\x0b': 'find', '\x14': 'togglemouse',
  '\x07': 'context', '\x0f': 'zoom', '\x0e': 'newchat', '\x0c': 'redraw', '\x15': 'clear', '\x17': 'word', '\x7f': 'backspace', '\b': 'backspace',
  '\r': 'enter', '\n': 'linefeed', '\t': 'tab', '\x1b': 'esc'
};

const ALT_KEYS = {
  '\r': 'linefeed',
  'b': 'wordleft', 'B': 'wordleft',
  'f': 'wordright', 'F': 'wordright',
  'd': 'worddelete', 'D': 'worddelete',
  '\x7f': 'word', '\b': 'word'
};

export function readKeys(emit, { clicks = false } = {}) {
  const decoder = new StringDecoder('utf8');
  let pending = '', timer, stopped = false;
  const stop = () => { stopped = true; clearTimeout(timer); pending = ''; };
  const feed = chunk => {
    if (stopped) return;
    clearTimeout(timer);
    pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    while (pending && !stopped) {
      if (pending.startsWith('\x1b[200~')) {
        const idx = pending.indexOf('\x1b[201~', 6);
        if (idx < 0) return;
        const text = pending.slice(6, idx);
        pending = pending.slice(idx + 6);
        emit({ name: 'paste', text });
        continue;
      }
      if (pending[0] === '\x1b') {
        if (pending.startsWith('\x1b\x1b[A') || pending.startsWith('\x1b\x1bOA')) {
          pending = pending.slice(4);
          emit({ name: 'agentprev' });
          continue;
        }
        if (pending.startsWith('\x1b\x1b[B') || pending.startsWith('\x1b\x1bOB')) {
          pending = pending.slice(4);
          emit({ name: 'agentnext' });
          continue;
        }
        if (pending === '\x1b\x1b' || pending === '\x1b\x1b[' || pending === '\x1b\x1bO') return;
        const mouse = pending.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
        if (mouse) {
          pending = pending.slice(mouse[0].length);
          const btn = Number(mouse[1]);
          if (btn === 64) emit({ name: 'wheelup' });
          else if (btn === 65) emit({ name: 'wheeldown' });
          else if (clicks && btn === 0 && mouse[4] === 'M') {
            emit({ name: 'click', x: Number(mouse[2]) - 1, y: Number(mouse[3]) - 1 });
          }
          continue;
        }
        if (/^\x1b\[<[0-9;]*$/.test(pending)) return;
        const match = pending.match(/^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[A-Z])/);
        if (match) {
          pending = pending.slice(match[0].length);
          const name = KEYS[match[0].replace('\x1bO', '\x1b[')];
          if (name) emit({ name });
          continue;
        }
        if (/^\x1b(?:\[[0-?]*[ -/]*|O)?$/.test(pending)) {
          timer = setTimeout(() => {
            const esc = pending === '\x1b'; pending = '';
            if (esc) emit({ name: 'esc' });
          }, 45);
          return;
        }
        if (pending.length >= 2) {
          const second = pending[1];
          pending = pending.slice(2);
          const altName = ALT_KEYS[second];
          if (altName) emit({ name: altName });
          continue;
        }
      }
      const literal = pending.match(/^[^\x00-\x1f\x7f]+/)?.[0];
      const token = literal || pending[0];
      pending = pending.slice(token.length);
      if (token === '\r' && pending[0] === '\n') pending = pending.slice(1);
      if (literal) emit({ name: 'text', text: token });
      else if (KEYS[token]) emit({ name: KEYS[token] });
    }
  };
  return { feed, stop };
}

const mouseOff = '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l';
const mouseOn = '\x1b[?1000h\x1b[?1006h';
const SIGNAL_CLEANUP = Symbol.for('octra.signalCleanup');

const screens = new WeakMap();
export const screenActive = (out = process.stdout) => screens.has(out);

export function holdScreen({ stdin = process.stdin, stdout = process.stdout } = {}) {
  let session = screens.get(stdout);
  if (!session) {
    const wasRaw = Boolean(stdin.isRaw);
    function restore() {
      if (!screens.delete(stdout)) return;
      process.off('exit', restore);
      for (const [name, stop] of signals) process.off(name, stop);
      stdin.pause();
      try { stdin.setRawMode(wasRaw); }
      finally { stdout.write(mouseOff + '\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l'); }
    }
    const signals = [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130]].map(([name, code]) => {
      const stop = () => {
        if (process.listeners(name).every(fn => fn[SIGNAL_CLEANUP])) {
          restore();
          process.exit(code);
        }
      };
      stop[SIGNAL_CLEANUP] = true;
      return [name, stop];
    });
    stdin.setRawMode(true);
    session = { count: 0, restore };
    screens.set(stdout, session);
    process.once('exit', restore);
    for (const [name, stop] of signals) process.on(name, stop);
    stdout.write('\x1b[?1049h\x1b[?2004h' + mouseOff + '\x1b[?25l');
  }
  session.count++;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (!--session.count) session.restore();
  };
}

export function enterScreen(onKey, { clicks = false, mouse = false, stdin = process.stdin, stdout = process.stdout } = {}) {
  const release = holdScreen({ stdin, stdout });
  let active = true;
  const keys = readKeys(key => {
    if (!active || (!mouse && ['click', 'wheelup', 'wheeldown'].includes(key.name))) return;
    onKey(key);
  }, { clicks });
  function leave() {
    if (!active) return;
    active = false;
    keys.stop();
    stdin.off('data', keys.feed);
    if (mouse) stdout.write(mouseOff);
    release();
  }
  leave.setMouse = enabled => {
    if (!active || mouse === enabled) return;
    mouse = enabled;
    stdout.write(mouse ? mouseOn : mouseOff);
  };
  if (mouse) stdout.write(mouseOn);
  stdin.on('data', keys.feed);
  stdin.resume();
  return leave;
}

export async function externalTerminal(fn) {
  const { stdin, stdout } = process;
  if (!screenActive(stdout)) return fn();
  const session = screens.get(stdout);
  stdin.pause();
  stdin.setRawMode(false);
  stdout.write(mouseOff + '\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l');
  try { return await fn(); }
  finally {
    if (screenActive(stdout)) {
      session?.paint?.reset?.();
      stdin.setRawMode(true);
      stdout.write('\x1b[?1049h\x1b[?2004h' + mouseOff + '\x1b[?25l');
    }
  }
}

export function screenPainter(out, t) {
  const session = screens.get(out);
  if (!session) return createPainter(out, t);
  return session.paint ??= createPainter(out, t);
}

export function createPainter(out, t = {}) {
  const base = t.surface || '';
  let last = [], oldW, oldH, oldCursor;
  const dirty = new Set();
  const restore = line => base ? line.replaceAll('\x1b[0m', base) : line;
  function paint(lines, w, h, reset = false) {
    let data = '', cursor = '';
    if (reset || oldW !== w || oldH !== h) {
      last = []; oldW = w; oldH = h; data += base + '\x1b[2J\x1b[H';
    }
    const next = [];
    for (let i = 0; i < h; i++) {
      let line = fit(lines[i] || '', w);
      const at = line.indexOf(CURSOR);
      if (at >= 0) {
        cursor = '\x1b[' + (i + 1) + ';' + (width(line.slice(0, at)) + 1) + 'H\x1b[?25h';
        line = line.replace(CURSOR, '');
      }
      next.push(line);
      if (!dirty.has(i) && (line === last[i] || (!base && !line && !last[i]))) continue;
      const painted = base && !t.eraseBackground ? base + pad(restore(line), w) : base + restore(line);
      data += '\x1b[' + (i + 1) + ';1H' + painted + '\x1b[K';
    }
    last = next;
    dirty.clear();
    if (data || cursor !== oldCursor) out.write('\x1b[?25l' + data + cursor);
    oldCursor = cursor;
  }
  paint.region = (x, y, rows, previous) => {
    let data = '';
    rows.forEach((row, i) => {
      if (row === previous[i]) return;
      data += '\x1b[' + (y + i + 1) + ';' + (x + 1) + 'H' + restore(row);
      dirty.add(y + i);
    });
    if (data) out.write('\x1b7' + base + data + '\x1b8');
  };
  paint.reset = () => {
    last = [];
    oldW = oldH = oldCursor = undefined;
    dirty.clear();
  };
  return paint;
}
