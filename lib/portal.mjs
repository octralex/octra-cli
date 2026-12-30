import { circleMark, ringMotion } from './ring.mjs';
import {
  canDraw, center, clean, columns, createPainter, CURSOR, edit, enterScreen,
  field, fit, inputLine, pad, plain, readKeys, screenTheme, space, theme, width, wrap
} from './terminal.mjs';

export const short = (text, head = 9, tail = 6, joiner = '…') => {
  const s = clean(text);
  return s.length > head + tail + joiner.length ? s.slice(0, head) + joiner + s.slice(-tail) : s;
};

export const brand = t => t.title((t.ascii ? '()' : t.star) + ' octra cli');

export function renderOctraEmblem({ version = '', subtitle = '', meta = '', t = theme(), w = columns(), h = process.stdout.rows || 24 } = {}) {
  const art = w >= 54 && h >= 16 ? circleMark(t, h >= 22 ? 6 : 5) : [];
  const left = art.length ? width(art[0]) + 4 : 0;
  const label = brand(t) + (version ? t.muted('  v' + clean(version)) : '');
  const lines = [label];
  const inner = Math.max(2, w - left - 4);
  if (subtitle) lines.push('', ...wrap(subtitle, inner).map(t.bright));
  if (meta) lines.push(...wrap(meta, inner).map(t.muted));
  const top = Math.max(0, Math.floor((art.length - lines.length) / 2));
  return ['', ...Array.from({ length: Math.max(art.length, lines.length + top) }, (_, i) =>
    fit('  ' + pad(art[i] || '', left) + (lines[i - top] || ''), w)), ''];
}

export const setupChoices = [
  ['create or resume workspace', 'generate or import a wallet', 'Creating a Circle uses OCT. Devnet uses test OCT; mainnet uses real OCT.'],
  ['restore or join a Circle', 'recovery file or Circle ID + password', 'Open an existing workspace on this device without syncing full chat.'],
  ['explore offline', 'open the sample workspace', 'No account, funds or network connection required.']
];

export function portalFrame(state, t, w, h, ring = {}) {
  if (w < 20 || h < 7) return [fit(brand(t), w), fit('resize to 21 x 7', w), fit('ctrl+c  quit', w)].slice(0, h);
  const setup = state.mode === 'setup';
  const margin = w >= 52 ? 2 : 1;
  const inner = w - 2 * margin;
  const title = brand(t);
  const version = state.version ? t.muted('v' + clean(state.version)) : '';
  const tag = state.network ? t.badge(' ' + clean(state.network) + ' ') : '';
  const start = title + (tag && width(title + tag) + 2 <= inner ? '  ' + tag : '');
  const top = [width(start + version) + 2 <= inner ? pad(start, inner - width(version)) + version : start];
  if (h >= 10) top.push(t.rule(inner));
  const keys = setup ? [[t.keys, 'choose'], ['enter', 'continue'], ['1-3', 'select'], ['esc', 'quit']] :
    [['enter', 'unlock'], ['ctrl+u', 'clear'], ['esc', 'quit']];
  let hints = '';
  for (const [key, help] of keys) {
    const next = (hints ? '   ' : '') + t.title(key) + ' ' + t.muted(help);
    if (width(hints + next) <= inner) hints += next;
  }
  const bottom = [...(h >= 11 ? [t.rule(inner)] : []), hints];
  const room = h - top.length - bottom.length;
  const panelWidth = Math.min(60, inner), content = [];
  const text = s => content.push(center(t.clip(s, panelWidth), panelWidth));
  if (setup) {
    if (room >= 8) {
      text(t.bright(panelWidth >= 42 ? 'agents, wallets and secrets in one Circle' : 'your Octra workspace'));
      content.push('');
    }
    for (const [i, [title, detail]] of setupChoices.entries()) {
      const active = i === state.choice;
      const prefix = (active ? t.arrow : ' ') + ' ' + (i + 1) + '  ';
      const label = prefix + title;
      const line = panelWidth >= 55 ? pad(label, 27) + t.muted(detail) : label;
      const fitted = panelWidth < width(label) ? (active ? t.arrow : ' ') + ' ' +
        ['create', 'join', 'explore offline'][i] : line;
      const row = pad(fit(fitted, panelWidth), panelWidth);
      content.push(active ? t.focus(row) : row);
    }
    if (room >= 7) {
      const note = wrap(setupChoices[state.choice][2], panelWidth);
      if (note.length + content.length < room) {
        content.push('');
        for (const line of note) text(t.muted(line));
      }
    }
  } else {
    text(t.title('unlock ' + clean(state.workspace || 'workspace')));
    if (room >= 5 && state.circleId) text(t.muted(short(state.circleId, 9, 6, t.more)));
    if (room >= 6) content.push('');
    const label = panelWidth < 36 ? 'password' : 'workspace password';
    const lead = t.bright(label) + ' ' + t.sky(t.arrow) + ' ';
    content.push(lead + inputLine(t, state.field, panelWidth - width(lead), '', true), t.rule(panelWidth));
    if (state.error && room > content.length) text(t.rose(state.error));
  }
  const free = room - content.length;
  const radius = Math.min(15, Math.floor(panelWidth / 2), free - (free >= 10 ? 4 : free >= 8 ? 3 : 1));
  const art = free < 5 ? [] : ring.tiles ? ring.tiles(radius) : circleMark(t, radius);
  const body = [...art.map(row => center(row, panelWidth)), ...(art.length ? (free > 8 ? ['', ''] : ['']) : []), ...content];
  const offset = Math.max(0, Math.floor((room - body.length) / 2));
  const left = space(margin), inset = space(Math.floor((w - panelWidth) / 2));
  if (art.length) {
    ring.x = inset.length + Math.floor((panelWidth - 2 * radius) / 2);
    ring.y = top.length + offset;
  }
  return Array.from({ length: h }, (_, i) => {
    if (i < top.length) return left + top[i];
    if (i >= h - bottom.length) return left + bottom[i - h + bottom.length];
    const line = body[i - top.length - offset];
    return line ? inset + line : '';
  });
}

export async function openPortal(options) {
  const { stdin, stdout } = process;
  const state = { ...options, choice: 0, field: field(), error: '' };
  const t = screenTheme(), paint = createPainter(stdout, t);
  const draw = () => {
    const w = columns(), h = stdout.rows || 24;
    paint(ring.render(box => portalFrame(state, t, w, h, box), Boolean(state.field.text)), w, h);
  };
  const ring = ringMotion(t, stdout, paint);
  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'];
  let leave, abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(new Error(state.mode === 'setup' ? 'setup cancelled' : 'cancelled'));
      for (const sig of signals) process.once(sig, abort);
      stdin.once('end', abort);
      stdout.on('resize', draw);
      leave = enterScreen(key => {
        const { name } = key;
        if (['interrupt', 'eof', 'esc'].includes(name)) return abort();
        if (columns() < 20 || (stdout.rows || 24) < 7) return;
        if (name === 'enter' || name === 'linefeed') {
          return resolve(state.mode === 'setup' ? String(state.choice + 1) : state.field.text);
        }
        if (state.mode === 'setup') {
          if (['up', 'backtab', 'left'].includes(name)) state.choice = (state.choice + 2) % 3;
          else if (['down', 'tab', 'right'].includes(name)) state.choice = (state.choice + 1) % 3;
          else if (key.text && /^[123]$/.test(key.text)) state.choice = Number(key.text) - 1;
        } else {
          state.error = '';
          if (name === 'paste') key.text = key.text.replace(/\r?\n$/, '');
          if (/[\r\n]/.test(key.text || '')) state.error = 'paste one line';
          else edit(state.field, key);
        }
        draw();
      });
      draw();
    });
  } finally {
    ring.stop();
    state.field = field();
    leave?.();
    for (const sig of signals) process.off(sig, abort);
    stdin.off('end', abort);
    stdout.off('resize', draw);
  }
}

export async function portalSelect({
  title,
  subtitle = '',
  body = [],
  fields = [],
  choices = [],
  initial = 0,
  version = '',
  network = '',
  allowBack = false
} = {}) {
  const opts = choices.filter(Boolean);
  if (!opts.length) throw new Error('no choices available');
  const { stdin, stdout } = process;
  const t = screenTheme(), paint = createPainter(stdout, t);
  let index = Math.max(0, Math.min(opts.length - 1, initial));
  let scroll = 0, lastPage = 0, pageStep = 1;

  const renderLines = (w, h) => {
    if (w < 20 || h < 7) return [fit(brand(t), w), fit('resize to 21 x 7', w), fit('ctrl+c  quit', w)].slice(0, h);
    const margin = w >= 60 ? 3 : 1;
    const inner = w - 2 * margin;
    const panelW = Math.min(76, inner);
    const tag = network ? t.badge(' ' + clean(network) + ' ') : '';
    const ver = version ? t.muted('v' + clean(version)) : '';
    const headLeft = brand(t) + (tag ? '  ' + tag : '');
    const top = [
      width(headLeft + ver) + 2 <= inner ? pad(headLeft, inner - width(ver)) + ver : t.clip(headLeft, inner),
      ...(h >= 12 ? [t.rule(inner)] : [])
    ];
    const hintParts = [[t.keys, 'choose'], ['enter', 'select']];
    if (opts.length <= 9) hintParts.push(['1-' + opts.length, 'jump']);
    if (allowBack) hintParts.push(['esc', 'back']);
    else hintParts.push(['esc', 'cancel']);
    let hints = '';
    for (const [k, label] of hintParts) {
      const bit = (hints ? '   ' : '') + t.title(k) + ' ' + t.muted(label);
      if (width(hints + bit) <= inner) hints += bit;
    }
    const bottom = [...(h >= 12 ? [t.rule(inner)] : []), hints];
    const room = Math.max(1, h - top.length - bottom.length);

    const content = [];
    content.push(t.title(t.star + '  ' + clean(title)));
    if (subtitle) content.push(...wrap(subtitle, panelW).map(t.muted));
    if (body.length) {
      content.push('');
      for (const para of body) {
        if (!para) { content.push(''); continue; }
        content.push(...wrap(para, panelW).map(t.bright));
      }
    }
    if (fields.length) {
      content.push('');
      for (const [k, v] of fields) {
        if (v === undefined || v === null || v === '') continue;
        const name = clean(k);
        const val = clean(String(v));
        const col = panelW < 42 || width(name) >= 16 ? 0 : 18;
        const wrapped = wrap(val, panelW - col);
        if (!col) content.push(t.muted(name));
        wrapped.forEach((ln, i) => content.push((col ? t.muted(pad(i ? '' : name, col)) : '') + ln));
      }
    }

    const menuRows = [''];
    const visible = Math.min(opts.length, Math.max(1, room - 3));
    const first = Math.max(0, Math.min(opts.length - visible, index - Math.floor(visible / 2)));
    for (let i = first; i < first + visible; i++) {
      const item = opts[i];
      const active = i === index;
      const prefix = (active ? t.arrow : ' ') + ' ' + (i + 1) + '  ';
      const labelText = prefix + clean(item.label);
      const hintText = item.hint ? clean(item.hint) : '';
      let rowText = labelText;
      if (hintText && panelW >= 54 && width(labelText) <= 32) {
        rowText = pad(labelText, 34) + (active ? hintText : t.muted(t.clip(hintText, panelW - 34)));
      } else if (hintText && width(labelText) + width(hintText) + 3 <= panelW) {
        rowText = pad(labelText, panelW - width(hintText)) + (active ? hintText : t.muted(hintText));
      }
      const fitted = pad(fit(rowText, panelW), panelW);
      menuRows.push(active ? t.focus(fitted) : (item.danger ? t.rose(fitted) : fitted));
    }
    const activeNote = opts[index]?.note;
    if (activeNote) {
      const note = wrap(activeNote, panelW);
      if (room >= menuRows.length + note.length + 4) menuRows.push('', ...note.map(t.muted));
      else content.push(...note.map(t.muted));
    }

    const availInfo = Math.max(2, room - menuRows.length);
    const pageSize = content.length > availInfo ? availInfo - 1 : availInfo;
    lastPage = Math.max(0, content.length - pageSize);
    pageStep = Math.max(1, pageSize - 1);
    scroll = Math.max(0, Math.min(scroll, lastPage));
    const visibleInfo = content.slice(scroll, scroll + pageSize);
    if (lastPage) {
      const action = opts[index].review && scroll < lastPage ? 'enter more' : 'pgup/dn';
      const range = (scroll + 1) + '-' + (scroll + pageSize) + '/' + content.length;
      visibleInfo.push(t.muted(fit(action + ' ' + range, panelW)));
    }

    const bodyAll = [...visibleInfo, ...menuRows];
    const offset = Math.max(0, Math.floor((room - bodyAll.length) / 2));
    const left = space(margin);
    const inset = space(Math.max(margin, Math.floor((w - panelW) / 2)));
    return Array.from({ length: h }, (_, i) => {
      if (i < top.length) return left + top[i];
      if (i >= h - bottom.length) return left + bottom[i - h + bottom.length];
      const line = bodyAll[i - top.length - offset];
      return line ? inset + line : '';
    });
  };

  const draw = () => {
    const w = columns(), h = stdout.rows || 24;
    paint(renderLines(w, h), w, h);
  };
  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'];
  let leave, abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(new Error(allowBack ? '__back__' : 'setup cancelled'));
      for (const sig of signals) process.once(sig, abort);
      stdin.once('end', abort);
      stdout.on('resize', draw);
      leave = enterScreen(key => {
        const { name } = key;
        if (['interrupt', 'eof'].includes(name)) return reject(new Error('setup cancelled'));
        if (name === 'esc') return abort();
        if (columns() < 20 || (stdout.rows || 24) < 7) return;
        if (name === 'enter' || name === 'linefeed') {
          if (opts[index].review && scroll < lastPage) {
            scroll = Math.min(lastPage, scroll + pageStep);
            return draw();
          }
          return resolve(opts[index].value);
        }
        if (['up', 'backtab', 'left'].includes(name) || key.text === 'k') {
          index = (index - 1 + opts.length) % opts.length;
        } else if (['down', 'tab', 'right'].includes(name) || key.text === 'j') {
          index = (index + 1) % opts.length;
        } else if (name === 'pageup' || name === 'wheelup') {
          scroll = Math.max(0, scroll - pageStep);
        } else if (name === 'pagedown' || name === 'wheeldown') {
          scroll += pageStep;
        } else if (key.text && /^[1-9]$/.test(key.text)) {
          const n = Number(key.text) - 1;
          if (n < opts.length) index = n;
        }
        draw();
      });
      draw();
    });
  } finally {
    leave?.();
    for (const sig of signals) process.off(sig, abort);
    stdin.off('end', abort);
    stdout.off('resize', draw);
  }
}

export function promptUnlock(options) {
  if (canDraw() && !options.forceRepl) return openPortal({ ...options, mode: 'unlock' });
  printUnlockPortal(options);
  return promptPassword('  workspace password');
}

export function clearScreen() {
  if (canDraw()) process.stdout.write('\x1b[2J\x1b[H');
}
export function printUnlockPortal({ version = '', workspace = '', network = '', circleId = '', forceRepl = false } = {}) {
  if (!forceRepl) clearScreen();
  const t = theme();
  const meta = [network, circleId && 'circle ' + short(circleId, 10, 6, t.more)].filter(Boolean).join(' ' + t.dot + ' ');
  console.log(renderOctraEmblem({ version, subtitle: workspace || 'unlock your workspace', meta }).join('\n'));
  console.log('  ' + t.rule(Math.min(74, columns() - 4)) + '\n');
}

export const spinner = (t, index) => t.sky((t.ascii ? '|/-\\' : '◐◓◑◒')[t.motion ? index % 4 : 0]);

export function startInlineSpinner(label) {
  if (!canDraw()) return { stop() {} };
  const t = theme();
  let i = 0;
  const draw = () => process.stdout.write('\r\x1b[K' + fit('  ' + spinner(t, i++) + ' ' + t.muted(clean(label)), columns()));
  draw();
  const timer = t.motion ? setInterval(draw, 90).unref() : null;
  return { stop(finalMsg = '') {
    clearInterval(timer);
    process.stdout.write('\r\x1b[K');
    if (finalMsg) console.log('  ' + clean(finalMsg));
  } };
}

export async function promptPassword(label = 'workspace password') {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    let data = '';
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) data += chunk;
    return data.replace(/\r?\n$/, '');
  }
  const t = theme(), draw = canDraw(), f = field();
  const wasRaw = Boolean(stdin.isRaw);
  const prompt = clean(label).trimEnd().replace(/[❯:>]$/, '').trimEnd();
  return new Promise((resolve, reject) => {
    const prefix = () => t.clip(prompt, Math.max(1, columns() - 10)) + ' ' + t.sky(t.arrow) + ' ';
    const paint = () => {
      if (!draw) return;
      const lead = prefix();
      const [left, right] = inputLine(t, f, Math.max(1, columns() - width(lead)), '', true).split(CURSOR);
      stdout.write('\r\x1b[K' + lead + left + right + (right ? '\x1b[' + width(right) + 'D' : ''));
    };
    const finish = cancelled => {
      keys.stop();
      stdin.off('data', keys.feed);
      stdin.off('end', abort);
      stdout.off('resize', paint);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      if (draw) stdout.write('\x1b[?2004l\r\x1b[K');
      else process.stderr.write('\n');
      if (cancelled) reject(new Error('cancelled'));
      else resolve(f.text);
    };
    const abort = () => finish(true);
    const keys = readKeys(key => {
      if (key.name === 'enter' || key.name === 'linefeed') return finish(false);
      if (['esc', 'eof', 'interrupt'].includes(key.name)) return abort();
      if (key.name === 'paste' && /[\r\n]/.test(key.text)) {
        key.text = key.text.replace(/\r?\n$/, '');
        if (/[\r\n]/.test(key.text)) return;
      }
      if (edit(f, key)) paint();
    });
    if (draw) stdout.write('\x1b[?2004h');
    else process.stderr.write(plain(prefix()));
    stdin.setRawMode(true);
    stdin.on('data', keys.feed);
    stdin.once('end', abort);
    stdout.on('resize', paint);
    stdin.resume();
    paint();
  });
}
