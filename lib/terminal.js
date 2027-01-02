import readline from 'node:readline';
import { OctraError } from './errors.js';
import { fit, width, pad, readKeys, CURSOR, plain, clean, field, editLine, inputLine } from './terminal-input.js';
export * from './terminal-input.js';
const [mouseOff, mouseOn] = ['\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l', '\x1b[?1000h\x1b[?1006h'];
const enterAlt = '\x1b[?1049h\x1b[?2004h' + mouseOff + '\x1b[?25l';
const leaveAlt = mouseOff + '\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l';
const SIGNAL_CLEANUP = Symbol.for('octra.signalCleanup');
export function screenEvents(abort, resize, once = false) {
  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'];
  for (const name of signals) process[once ? 'once' : 'on'](name, abort);
  process.stdin.once('end', abort);
  process.stdout.on('resize', resize);
  return () => {
    for (const name of signals) process.off(name, abort);
    process.stdin.off('end', abort);
    process.stdout.off('resize', resize);
  };
}
const screens = new WeakMap();
export const screenActive = (out = process.stdout) => screens.has(out);
export function holdScreen({ stdin = process.stdin, stdout = process.stdout } = {}) {
  let session = screens.get(stdout);
  if (!session) {
    const wasRaw = Boolean(stdin.isRaw);
    const restore = () => {
      if (!screens.delete(stdout)) return;
      process.off('exit', restore);
      for (const [name, stop] of signals) process.off(name, stop);
      stdin.pause();
      try {
        stdin.setRawMode(wasRaw);
      } finally {
        stdout.write(leaveAlt);
      }
    };
    const signals = Object.entries({ SIGTERM: 143, SIGHUP: 129, SIGINT: 130 }).map(([name, code]) => {
      const stop = () => {
        if (!process.listeners(name).every(fn => fn[SIGNAL_CLEANUP])) return;
        restore();
        process.exit(code);
      };
      stop[SIGNAL_CLEANUP] = true;
      return [name, stop];
    });
    stdin.setRawMode(true);
    session = { count: 0, restore };
    screens.set(stdout, session);
    process.once('exit', restore);
    for (const [name, stop] of signals) process.on(name, stop);
    stdout.write(enterAlt);
  }
  session.count++;
  let active = true;
  return () => active && ((active = false), !--session.count && session.restore());
}
export function enterScreen(onKey, { clicks = false, mouse = false, stdin = process.stdin, stdout = process.stdout } = {}) {
  const release = holdScreen({ stdin, stdout });
  let active = true;
  const emit = key => active && (mouse || !['click', 'wheelup', 'wheeldown'].includes(key.name)) && onKey(key);
  const keys = readKeys(emit, { clicks });
  const leave = () =>
    active && ((active = false), keys.stop(), stdin.off('data', keys.feed), mouse && stdout.write(mouseOff), release());
  leave.setMouse = enabled => active && mouse !== enabled && ((mouse = enabled), stdout.write(mouse ? mouseOn : mouseOff));
  if (mouse) stdout.write(mouseOn);
  return (stdin.on('data', keys.feed), stdin.resume(), leave);
}
export async function externalTerminal(fn) {
  const { stdin, stdout } = process;
  if (!screenActive(stdout)) return fn();
  const session = screens.get(stdout);
  stdin.pause();
  stdin.setRawMode(false);
  stdout.write(leaveAlt);
  try {
    return await fn();
  } finally {
    if (screenActive(stdout)) {
      session?.paint?.reset?.();
      stdin.setRawMode(true);
      stdout.write(enterAlt);
    }
  }
}
export function screenPainter(out, t) {
  const session = screens.get(out);
  return session ? (session.paint ??= createPainter(out, t)) : createPainter(out, t);
}
export function createPainter(out, t = {}) {
  const base = t.surface || '';
  let [prev, oldW, oldH, oldCursor] = [[], undefined, undefined, undefined];
  const dirty = new Set();
  const safeRow = raw => {
    const str = String(raw || '');
    if (!str || (!str.includes('\x1b') && !str.includes('\x00'))) return str ? clean(str) : '';
    return str
      .split(/(\x1b\[[\d;]*m|\x00)/)
      .map((part, idx) => (idx % 2 === 1 ? part : clean(part)))
      .join('');
  };
  const restore = line => (base ? line.replaceAll('\x1b[0m', base) : line);
  function paint(lines, w, h, reset = false) {
    let [data, cursor] = ['', ''];
    if (reset || oldW !== w || oldH !== h) {
      [prev, oldW, oldH] = [[], w, h];
      data += base + '\x1b[2J\x1b[H';
    }
    const next = [];
    for (let i = 0; i < h; i++) {
      const [raw, p] = [lines[i] || '', prev[i]];
      if (!dirty.has(i) && p && raw === p.raw) {
        next.push(p);
        if (p.col >= 0) cursor = `\x1b[${i + 1};${p.col}H\x1b[?25h`;
        continue;
      }
      let [line, col] = [fit(safeRow(raw), w), -1];
      const at = line.indexOf(CURSOR);
      if (at >= 0) {
        col = width(line.slice(0, at)) + 1;
        cursor = `\x1b[${i + 1};${col}H\x1b[?25h`;
        line = line.replace(CURSOR, '');
      }
      next.push({ raw, line, col });
      if (!dirty.has(i) && (line === p?.line || (!base && !line && !p?.line))) continue;
      data += `\x1b[${i + 1};1H${base && !t.eraseBackground ? base + pad(restore(line), w) : base + restore(line)}\x1b[K`;
    }
    prev = next;
    dirty.clear();
    if (data || cursor !== oldCursor) out.write('\x1b[?25l' + data + cursor);
    oldCursor = cursor;
  }
  paint.region = (x, y, rows, previous) => {
    let data = '';
    rows.forEach((row, i) => {
      const safe = safeRow(row);
      if (safe === previous[i]) return;
      data += `\x1b[${y + i + 1};${x + 1}H${restore(safe)}`;
      dirty.add(y + i);
    });
    if (data) out.write('\x1b7' + base + data + '\x1b8');
  };
  paint.reset = () => (([prev, oldW, oldH, oldCursor] = [[], undefined, undefined, undefined]), dirty.clear());
  return paint;
}
const inks = Object.fromEntries(
  'blue 0;0;219 20 34|paper 255;255;255 231 97|black 17;17;24 16 30|focus 255;255;0 226 93|amber 245;166;35 214 93|green 106;246;85 83 92|dim 184;191;255 147 37|rule 112;127;245 69 94|alert 255;165;144 217 91|greenOnWhite 0;104;47 22 32|dimOnWhite 69;75;112 60 90|ruleOnWhite 147;154;205 103 90|alertOnWhite 160;38;14 124 31|ice 209;222;255 189 97|rim 152;178;255 111 96|shadow 89;113;243 69 94|fringe 46;57;232 63 94|blueOnDark 148;172;255 111 94'
    .split('|')
    .map(s => {
      const [k, rgb, i, b] = s.split(' ');
      return [k, [rgb, Number(i), Number(b)]];
    })
);
const glyphs = ascii => {
  const keys = 'star small dot arrow next more lineChar bar mask tick mark half up down keys tabs'.split(' ');
  const chars = (ascii ? 'o + . > -> ... - | * + * ~ ^ v up/down left/right' : '○ ◆ · ▸ → … ─ │ • ✓ ● ◐ ↑ ↓ ↑↓ ←→').split(' ');
  return Object.fromEntries(chars.map((v, i) => [keys[i], v]));
};
export function theme(env = process.env, tty = process.stdout.isTTY, fullScreen = false) {
  const dumb = env.TERM === 'dumb';
  const ascii = dumb || env.OCTRA_ASCII === '1' || /^(C|POSIX)$/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '');
  const [mode, nativeLight] = [env.OCTRA_THEME?.toLowerCase(), /^(7|1[0-5])$/.test(env.COLORFGBG?.split(';').at(-1))];
  const branded = fullScreen && !['light', 'dark', 'terminal'].includes(mode);
  const light = mode === 'light' || (!branded && mode !== 'dark' && nativeLight);
  const color = tty && !dumb && !('NO_COLOR' in env) && env.FORCE_COLOR !== '0';
  const rgb = /truecolor|24bit/i.test(env.COLORTERM) || /direct/i.test(env.TERM);
  const depth = !color ? 0 : rgb ? 24 : env.TERM?.includes('256color') ? 8 : 4;
  const channel = (name, bg = false) => {
    const [c, index, basic] = inks[name];
    const p = bg ? '48;' : '38;';
    return depth === 24 ? p + '2;' + c : depth === 8 ? p + '5;' + index : String(basic + (bg ? 10 : 0));
  };
  const pair = (fg, bg) => channel(fg) + ';' + channel(bg, true);
  const base = !depth || !fullScreen ? '' : branded ? pair('paper', 'blue') : mode === 'light' ? pair('black', 'paper') : '';
  const surface = base ? '\x1b[0;' + base + 'm' : '';
  const eraseBackground = /^xterm(?:-|$)/.test(env.TERM || '') && !env.TMUX && !env.STY;
  const colors = { depth, light, branded: !!(depth && branded), surface, eraseBackground, reset: depth ? '\x1b[0m' : '' };
  const t = { ascii, motion: !dumb && env.OCTRA_REDUCED_MOTION !== '1', ...colors, ...glyphs(ascii) };
  const style = code => value => (!depth || !value ? String(value ?? '') : '\x1b[' + code + 'm' + value + t.reset);
  const ink = (key, bold = false) => style((bold ? '1;' : '') + channel(key));
  const accent = light ? 'blue' : 'focus';
  const ring = light ? ['paper', 'blue', 'fringe', 'shadow', 'rim', 'ice'] : ['blue', 'paper', 'ice', 'rim', 'shadow', 'fringe'];
  const adaptive = name => ink(light ? name + 'OnWhite' : name);
  const bright = base ? ink(light ? 'black' : 'paper') : s => s;
  const iris = ink(light ? 'blue' : branded ? 'focus' : 'blueOnDark');
  const styles = { strong: style(1), title: ink(accent, true), bright, gold: ink(accent), sky: ink(accent), iris };
  const accents = { mint: adaptive('green'), rose: adaptive('alert'), muted: adaptive('dim'), line: adaptive('rule') };
  Object.assign(t, styles, accents, {
    ringInk: (fg, bg) => {
      if (!depth) return '';
      const codes = [];
      if (fg !== null && fg !== undefined) codes.push(channel(ring[fg]));
      if (bg !== null && bg !== undefined) codes.push(!bg && !base ? '49' : channel(ring[bg], true));
      return '\x1b[' + codes.join(';') + 'm';
    },
    focus: s => (depth ? style('1;' + pair('blue', 'focus'))(plain(s)) : s),
    amberBar: s => (depth ? style('1;' + pair('black', 'amber'))(plain(s)) : s),
    badge: s => (depth ? style(light ? pair('paper', 'blue') : pair('blue', 'paper'))(plain(s)) : s),
    active: s => (depth ? t.focus(' ' + s + ' ') : '[' + s + ']'),
    rule: n => t.line(t.lineChar.repeat(Math.max(0, n))),
    clip: (s, n) => fit(s, n, t.more),
    join: parts => parts.filter(Boolean).join(t.muted(' ' + t.dot + ' '))
  });
  return t;
}
export const screenTools = (t = screenTheme(), stdout = process.stdout) => ({ t, stdout, paint: screenPainter(stdout, t) });
export const advanceSpinner = (state, draw) => (state.spin++, draw());
export const screenTheme = () => theme(process.env, process.stdout.isTTY, true);
export const canDraw = () => Boolean(process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb');
export const columns = () => Math.max(1, (process.stdout.columns || 80) - 1);
export async function promptPassword(label = 'workspace password') {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    let data = '';
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) data += chunk;
    return data.replace(/\r?\n$/, '');
  }
  const [t, draw] = [theme(), canDraw()];
  const [f, wasRaw] = [field(), Boolean(stdin.isRaw)];
  const title = clean(label).trimEnd();
  const prompt = title.replace(/\s*[❯:>]$/, '');
  return new Promise((resolve, reject) => {
    const prefix = () => t.clip(prompt, Math.max(1, columns() - 10)) + ' ' + t.sky(t.arrow) + ' ';
    const paint = () => {
      if (!draw) return;
      const lead = prefix();
      const [left, right] = inputLine(t, f, Math.max(1, columns() - width(lead)), '', true).split(CURSOR);
      stdout.write('\r\x1b[K' + lead + left + right + (right ? '\x1b[' + width(right) + 'D' : ''));
    };
    let done = false;
    const finish = cancelled => {
      if (done) return;
      done = true;
      const value = f.text;
      f.text = '';
      keys.stop();
      stdin.off('data', keys.feed).off('end', abort);
      stdout.off('resize', paint);
      for (const sig of ['SIGTERM', 'SIGHUP', 'exit']) process.off(sig, abort);
      if (stdin.isTTY) stdin.setRawMode(wasRaw);
      stdin.pause();
      if (draw) stdout.write('\x1b[?2004l\r\x1b[K');
      else process.stderr.write('\n');
      return cancelled ? reject(new OctraError('ERR_CANCELLED', 'cancelled')) : resolve(value);
    };
    const abort = () => finish(true);
    const keys = readKeys(key => {
      if (key.name === 'enter' || key.name === 'linefeed') return finish(false);
      if (['esc', 'eof', 'interrupt'].includes(key.name)) return abort();
      if (editLine(f, key) === '') paint();
    });
    if (draw) stdout.write('\x1b[?2004h');
    else process.stderr.write(plain(prefix()));
    stdin.setRawMode(true);
    for (const sig of ['SIGTERM', 'SIGHUP', 'exit']) process.once(sig, abort);
    stdin.on('data', keys.feed).once('end', abort).resume();
    stdout.on('resize', paint);
    paint();
  });
}
export const spinner = (t, index) => t.sky((t.ascii ? '|/-\\' : '◐◓◑◒')[t.motion ? index % 4 : 0]);
export function busyIndicator(label, options, render) {
  const { stdin, stdout, stderr } = process;
  const full = screenActive();
  if (full ? !canDraw() : !stderr.isTTY || process.env.TERM === 'dumb') return { stop() {}, update() {} };
  const t = full ? screenTheme() : theme();
  const paint = full && screenPainter(stdout, t);
  let [spin, stopped, interrupted] = [0, false, false];
  function draw() {
    if (stopped) return;
    const [w, h] = [columns(), stdout.rows || 24];
    if (full) paint(render({ title: 'octra workspace', ...options, busy: true, status: label, spin: spin++ }, t, w, h), w, h);
    else stderr.write('\r\x1b[K' + fit('  ' + spinner(t, spin++) + ' ' + t.muted(clean(label)), w));
  }
  function onData(chunk) {
    for (const key of String(chunk))
      if (key === '\x03' && !stopped) {
        if (options.onInterrupt && !interrupted) {
          interrupted = true;
          options.onInterrupt();
          continue;
        }
        stop();
        process.emit('SIGINT', 'SIGINT');
        if (process.listeners('SIGINT').every(fn => fn[SIGNAL_CLEANUP])) process.exit(130);
      }
  }
  const timer = t.motion ? setInterval(draw, 100).unref() : null;
  function stop(finalMsg = '') {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    stdout.off('resize', draw);
    if (full) {
      stdin.off('data', onData);
      if (!stdin.listenerCount('data')) stdin.pause();
    } else stderr.write('\r\x1b[K' + (finalMsg ? clean(finalMsg) + '\n' : ''));
  }
  if (full && !stdin.listenerCount('data')) stdin.on('data', onData).resume();
  return (stdout.on('resize', draw), draw(), { stop, update: text => ((label = text), draw()) });
}
export function readLine(prompt, options = {}) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, ...options });
    rl.once?.('SIGINT', () => rl.close());
    rl.once?.('close', () => resolve(null));
    rl.question(prompt, answer => (resolve(answer), rl.close()));
  });
}
