import { choicesLayout, chrome, fitsScreen, geometry, page, prose, resizeNotice, shortcuts } from './screen-layout.mjs';
import { circleMark, ringMotion } from './ring.mjs';
import {
  canDraw, center, clean, columns, screenActive, screenPainter, CURSOR, edit, enterScreen,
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
  ['create or resume workspace', 'generate or import a wallet', 'creating a circle uses OCT. devnet uses test OCT, mainnet uses real OCT.'],
  ['restore or join a circle', 'recovery file or circle ID + password', 'open an existing workspace on this device without syncing full chat.'],
  ['explore offline', 'open the sample workspace', 'no account, funds or network connection required.']
];

export function portalFrame(state, t, w, h, ring = {}) {
  if (!fitsScreen(w, h)) return resizeNotice(w, h);
  const setup = state.mode === 'setup';
  const g = geometry(w, h);
  const { inner, room } = g;
  const head = portalHeader(t, g.inner, state);
  const keys = setup ? [[t.keys, 'choose'], ['enter', 'continue'], ['esc', 'quit'], ['1-3', 'jump']] :
    [['enter', 'unlock'], ['esc', 'quit'], ['ctrl+u', 'clear']];
  const hints = shortcuts(t, g.inner, keys);
  const content = [];
  const text = s => content.push(center(t.clip(s, inner), inner));
  if (setup) {
    if (room >= 8) {
      text(t.bright(inner >= 42 ? 'agents, wallets and secrets in one circle' : 'your octra workspace'));
      content.push('');
    }
    const maxLabel = Math.max(...setupChoices.map(([label], i) => width('  ' + (i + 1) + '  ' + label)));
    const detailCol = maxLabel + 3;
    const maxDetail = Math.max(...setupChoices.map(([, d]) => width(d)));
    const inlineDetail = detailCol + maxDetail <= inner;
    const notes = setupChoices.map(item => wrap(item[2], inner));
    const noteHeight = Math.max(...notes.map(note => note.length));
    const available = room - content.length - setupChoices.length;
    const showNote = room >= 7 && available > noteHeight;
    const spaced = available - (showNote ? noteHeight + 1 : 0) >= setupChoices.length - 1;
    for (const [i, [labelTitle, detail]] of setupChoices.entries()) {
      if (spaced && i) content.push('');
      const active = i === state.choice;
      const prefix = (active ? t.arrow : ' ') + ' ' + (i + 1) + '  ';
      const label = prefix + labelTitle;
      const line = inlineDetail
        ? pad(label, detailCol) + (active ? detail : t.muted(detail))
        : label;
      const fitted = inner < width(label) ? (active ? t.arrow : ' ') + ' ' +
        ['create', 'join', 'explore offline'][i] : line;
      const row = pad(fit(fitted, inner), inner);
      content.push(active ? t.focus(row) : row);
    }
    if (showNote) {
      content.push('');
      const note = notes[state.choice] || [];
      for (let i = 0; i < noteHeight; i++) text(t.muted(note[i] || ''));
    }
  } else {
    text(t.title('unlock ' + clean(state.workspace || 'workspace')));
    if (room >= 5 && state.circleId) text(t.muted(short(state.circleId, 9, 6, t.more)));
    if (room >= 6) content.push('');
    const label = inner < 36 ? 'password' : 'workspace password';
    const lead = t.bright(label) + ' ' + t.sky(t.arrow) + ' ';
    content.push(lead + inputLine(t, state.field, inner - width(lead), '', true), t.rule(inner));
    if (room > content.length) text(t.rose(state.error || ''));
  }
  const free = room - content.length;
  const radius = Math.min(15, Math.floor(inner / 2), free - (free >= 10 ? 4 : free >= 8 ? 3 : 1));
  const art = free < 5 ? [] : ring.tiles ? ring.tiles(radius) : circleMark(t, radius);
  const body = [...art.map(row => center(row, inner)), ...(art.length ? (free > 8 ? ['', ''] : ['']) : []), ...content];
  const offset = Math.max(0, Math.floor((room - body.length) / 2));
  if (art.length) {
    ring.x = g.margin + Math.floor((inner - 2 * radius) / 2);
    ring.y = g.edge + offset;
  }
  return chrome(t, g, head, [...Array(offset).fill(''), ...body], hints);
}

export async function openPortal(options) {
  const { stdin, stdout } = process;
  const state = { ...options, choice: 0, field: field(), error: '' };
  const t = screenTheme(), paint = screenPainter(stdout, t);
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
        if (!fitsScreen(columns(), stdout.rows || 24)) return;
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

function portalHeader(t, inner, { version = '', network = '' }) {
  const tag = network ? t.badge(' ' + clean(network) + ' ') : '';
  const ver = version ? t.muted('v' + clean(version)) : '';
  const left = brand(t) + (tag ? '  ' + tag : '');
  if (width(left) > inner) return t.title('octra') + ' ' + tag;
  return width(left + ver) + 2 <= inner ? pad(left, inner - width(ver)) + ver : left;
}

function portalContent(t, w, { subtitle, body = [], fields = [], details }, breaks) {
  const lines = [];
  if (subtitle) lines.push(...prose(subtitle, w).map(t.muted));
  if (body.length && lines.length && w >= 46) lines.push('');
  for (const p of body) {
    if (!p && !lines.at(-1)) continue;
    const text = clean(p || '', true);
    const indent = text.match(/^\d+\. /)?.[0] || '';
    if (indent && lines.at(-1)) lines.push('');
    const rows = prose(text.slice(indent.length), w - indent.length);
    rows.forEach((s, i) => lines.push(t.bright((i ? space(indent.length) : indent) + s)));
  }
  if (details) {
    if (lines.at(-1) && w >= 46) lines.push('');
    const groups = [], start = lines.length;
    lines.push(...details(t, w, groups));
    for (const at of groups) breaks.push(start + at);
  }
  const valid = fields.filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (valid.length && lines.at(-1) && w >= 46) lines.push('');
  const max = Math.max(0, ...valid.map(([k]) => width(clean(k))));
  const col = w >= 42 && max <= Math.min(24, Math.floor(w * 0.36)) ? max + 3 : 0;
  for (const [k, v] of valid) {
    const name = clean(k);
    const value = clean(v, true);
    const wide = width(value) > w - col && !/\s/.test(value);
    const left = wide ? 0 : col || (width(name + value) + 2 <= w ? width(name) + 2 : 0);
    if (!left || ['circle privacy', 'remaining steps', 'recovery file', 'bridge app', 'burn amount', 'required setup'].includes(name)) breaks.push(lines.length);
    if (!left) lines.push(...wrap(name, w).map(t.muted));
    const text = /password|vault|private key/i.test(name) ? wrap(value, w - left, true) : prose(value, w - left);
    const ink = /^(confirmed balance|balance after fees)$/.test(name) ? t.mint :
      /^(estimated fee|maximum gas fee|burn amount|minimum)$/.test(name) ? t.gold :
        name === 'simulation' || name === 'verified' ? (/^(passed|yes)/.test(value) ? t.mint : t.gold) : t.bright;
    text.forEach((s, i) => lines.push((left ? t.muted(pad(i ? '' : name, left)) : '') + ink(s)));
  }
  return lines;
}

function portalPage(state, t, w, h, metrics, make) {
  if (!fitsScreen(w, h)) return resizeNotice(w, h);
  const g = geometry(w, h);
  const heading = clean(state.title);
  const step = heading.match(/^setup [·.] step (\d+) of (\d+) [·.] (.*)$/);
  const title = step ? (g.inner >= 46 ? 'step ' + step[1] + ' of ' + step[2] + '  ' : step[1] + '/' + step[2] + '  ') + step[3] : heading;
  const breaks = [];
  const lines = portalContent(t, g.inner, state, breaks);
  return page(t, g, {
    header: portalHeader(t, g.inner, state), title, lines, breaks, scroll: state.scroll || 0, metrics, ...make(g, lines)
  });
}

export function portalSelectFrame(state, t, w, h, metrics) {
  return portalPage(state, t, w, h, metrics, g => {
    const options = (state.choices || []).filter(Boolean);
    if (state.reader) return { hints: [[t.keys, 'scroll'], ['pgup/dn', 'page'], ['esc', state.escapeLabel || 'close'], ['q', 'close']] };
    const numbered = options.length <= 9;
    const menu = choicesLayout(t, options, state.index, g.inner, numbered);
    const review = Boolean(options[menu.index]?.review);
    const hints = [
      options.length > 1 && [t.keys, 'choose'], ['enter', 'select'], ['esc', state.escapeLabel || (state.allowBack ? 'back' : 'cancel')],
      options.length > 1 && numbered && ['1-' + options.length, 'jump']
    ];
    const counter = options.length > 1 && (!numbered || options.length + 5 > g.height);
    return { menu, review, hints, meta: counter ? (menu.index + 1) + '/' + options.length : '' };
  });
}

function movePage(metrics, name) {
  if (!['pageup', 'pagedown', 'wheelup', 'wheeldown'].includes(name)) return false;
  const by = name.endsWith('up') ? -metrics.pageStep : metrics.pageStep;
  metrics.scroll = Math.max(0, Math.min(metrics.lastPage, metrics.scroll + by));
  return true;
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
  allowBack = false,
  escapeLabel = '',
  escapeValue,
  reader = false,
  details
} = {}) {
  const opts = choices.filter(Boolean);
  if (!reader && !opts.length) throw new Error('no choices available');
  const { stdin, stdout } = process;
  const t = screenTheme(), paint = screenPainter(stdout, t);
  let index = Math.max(0, Math.min(opts.length - 1, initial));
  const metrics = { scroll: 0, lastPage: 0, pageStep: 1 };
  let previousWidth, previousHeight;
  const draw = () => {
    const w = columns(), h = stdout.rows || 24;
    if (w !== previousWidth || h !== previousHeight) metrics.scroll = 0;
    previousWidth = w; previousHeight = h;
    paint(portalSelectFrame({
      title, subtitle, body, fields, choices: opts, index, scroll: metrics.scroll, version, network, allowBack, escapeLabel, reader, details
    }, t, w, h, metrics), w, h);
  };
  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'];
  let leave, abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(new Error('setup cancelled'));
      for (const sig of signals) process.once(sig, abort);
      stdin.once('end', abort);
      stdout.on('resize', draw);
      leave = enterScreen(key => {
        const { name } = key;
        if (['interrupt', 'eof'].includes(name)) return reject(new Error('setup cancelled'));
        if (name === 'esc' || (key.text === 'q' && (reader || escapeValue === 'exit'))) {
          if (reader) return resolve();
          if (escapeValue !== undefined) return resolve(escapeValue);
          return allowBack ? reject(backToWelcome()) : abort();
        }
        if (!fitsScreen(columns(), stdout.rows || 24)) return;
        if (reader) {
          if (name === 'up' || key.text === 'k') metrics.scroll = Math.max(0, metrics.scroll - 1);
          else if (name === 'down' || key.text === 'j') metrics.scroll = Math.min(metrics.lastPage, metrics.scroll + 1);
          else if (name === 'home') metrics.scroll = 0;
          else if (name === 'end') metrics.scroll = metrics.lastPage;
          else if (name === 'enter' || name === 'linefeed' || key.text === ' ') {
            if (metrics.scroll >= metrics.lastPage) return resolve();
            movePage(metrics, 'pagedown');
          } else movePage(metrics, name);
          return draw();
        }
        if (name === 'enter' || name === 'linefeed') {
          if (opts[index].review && metrics.scroll < metrics.lastPage) {
            metrics.scroll = Math.min(metrics.lastPage, metrics.scroll + metrics.pageStep);
            return draw();
          }
          return resolve(opts[index].value);
        }
        const prior = index;
        if (['up', 'backtab', 'left'].includes(name) || key.text === 'k') {
          index = (index - 1 + opts.length) % opts.length;
        } else if (['down', 'tab', 'right'].includes(name) || key.text === 'j') {
          index = (index + 1) % opts.length;
        } else if (opts.length <= 9 && key.text && /^[1-9]$/.test(key.text)) {
          const n = Number(key.text) - 1;
          if (n < opts.length) index = n;
        } else movePage(metrics, name);
        if (prior !== index) metrics.scroll = Math.min(metrics.scroll, metrics.sharedRows);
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

export function portalInputFrame(state, t, w, h, metrics) {
  return portalPage(state, t, w, h, metrics, ({ inner, height }, lines) => {
    const { defaultValue = '', inputState = field(), mask, error } = state;
    const label = clean(state.label || state.title);
    const hint = state.placeholder || (defaultValue && !mask ? clean(defaultValue) : '');
    const lead = t.bright(label) + ' ' + t.sky(t.arrow) + ' ';
    const actions = [];
    let prefix = lead;
    if (width(lead) + (state.review ? 5 : Math.max(12, Math.min(inner - 2, width(hint)))) > inner) {
      prefix = t.sky(t.arrow) + ' ';
      if (width(label) <= inner && height >= 7) actions.push(t.bright(label));
      else lines.unshift(...wrap(label, inner).map(t.bright));
    }
    if (defaultValue && !mask && width(hint) > inner - width(prefix)) lines.push(...wrap('default ' + hint, inner).map(t.muted));
    actions.push(prefix + inputLine(t, inputState, inner - width(prefix), hint, mask));
    if (height >= 8) actions.push(t.rule(inner));
    const hints = state.review && !inputState.text ? [['enter/esc', 'cancel']] : [
      ['enter', state.review ? 'submit' : 'continue'], ['esc', state.backToMenu ? 'back' : state.allowBack ? 'welcome' : 'cancel'], ['ctrl+u', 'clear']
    ];
    return { actions, error, review: state.review && Boolean(inputState.text), hints };
  });
}

export function portalWaitFrame(state, t, w, h, metrics) {
  return portalPage(state, t, w, h, metrics, g => {
    const status = wrap(state.status || 'checking...', g.inner - 3).map((s, i) =>
      (i ? '   ' : spinner(t, state.spin || 0) + '  ') + t.sky(s));
    return { status, hints: state.busy ? [] : [['esc', state.allowBack ? 'funding' : 'pause setup'], ['ctrl+c', 'pause setup']] };
  });
}

function backToWelcome() {
  return Object.assign(new Error('return to welcome'), { code: 'OCTRA_WELCOME' });
}

export async function portalInput({
  title,
  subtitle = '',
  body = [],
  fields = [],
  label = '',
  defaultValue = '',
  placeholder = '',
  mask = false,
  allowBack = false,
  backToMenu = false,
  optional = false,
  review = false,
  exact = false,
  details,
  validate = null,
  version = '',
  network = ''
} = {}) {
  const { stdin, stdout } = process;
  const t = screenTheme(), paint = screenPainter(stdout, t);
  const metrics = { scroll: 0 };
  let previousWidth, previousHeight;
  let inputState = field();
  let error = '';
  const draw = () => {
    const w = columns(), h = stdout.rows || 24;
    if (review && (w !== previousWidth || h !== previousHeight)) metrics.scroll = 0;
    previousWidth = w; previousHeight = h;
    paint(portalInputFrame({
      title, subtitle, body, fields, details, review, label, defaultValue, placeholder, mask, inputState, error,
      version, network, allowBack, backToMenu, scroll: metrics.scroll
    }, t, w, h, metrics), w, h);
  };
  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'];
  let leave, abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(new Error('setup cancelled'));
      for (const sig of signals) process.once(sig, abort);
      stdin.once('end', abort);
      stdout.on('resize', draw);
      leave = enterScreen(key => {
        const { name } = key;
        if (name === 'esc' && backToMenu) return resolve(null);
        if (name === 'esc' && allowBack) return reject(backToWelcome());
        if (['interrupt', 'eof', 'esc'].includes(name)) return abort();
        if (!fitsScreen(columns(), stdout.rows || 24)) return;
        if (name === 'enter' || name === 'linefeed') {
          const raw = mask || exact ? inputState.text : inputState.text.trim();
          if (review && raw && metrics.scroll < metrics.lastPage) {
            metrics.scroll = Math.min(metrics.lastPage, metrics.scroll + metrics.pageStep);
            return draw();
          }
          metrics.scroll = 0;
          const val = raw || defaultValue;
          if (!val && !optional) {
            error = 'a value is required';
            return draw();
          }
          if (typeof validate === 'function') {
            const msg = validate(val);
            if (msg) {
              error = String(msg);
              return draw();
            }
          }
          return resolve(val);
        }
        if (movePage(metrics, name)) return draw();
        error = '';
        if (name === 'paste') key.text = key.text.replace(/\r?\n$/, '');
        if (/[\r\n]/.test(key.text || '')) error = 'paste one line at a time';
        else edit(inputState, key);
        draw();
      });
      draw();
    });
  } finally {
    inputState = field();
    leave?.();
    for (const sig of signals) process.off(sig, abort);
    stdin.off('end', abort);
    stdout.off('resize', draw);
  }
}

export async function portalWait({
  title,
  subtitle = '',
  body = [],
  fields = [],
  allowBack = false,
  initialStatus = 'checking...',
  pollFn,
  intervalMs = 3000,
  version = '',
  network = ''
} = {}) {
  const { stdin, stdout } = process;
  const t = screenTheme(), paint = screenPainter(stdout, t);
  let statusText = initialStatus;
  let spinIdx = 0;
  let stopped = false;
  let spinTimer = null;
  let pollTimer = null;
  const metrics = { scroll: 0 };
  const draw = () => {
    if (stopped) return;
    const w = columns(), h = stdout.rows || 24;
    paint(portalWaitFrame({ title, subtitle, body, fields, status: statusText, spin: spinIdx,
      version, network, allowBack, scroll: metrics.scroll }, t, w, h, metrics), w, h);
  };
  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'];
  let leave, abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => {
        if (stopped) return;
        stopped = true;
        reject(new Error('setup paused'));
      };
      for (const sig of signals) process.once(sig, abort);
      stdin.once('end', abort);
      stdout.on('resize', draw);
      leave = enterScreen(key => {
        if (key.name === 'esc' && allowBack) { stopped = true; return resolve(null); }
        if (['interrupt', 'eof', 'esc'].includes(key.name)) return abort();
        if (movePage(metrics, key.name)) draw();
      });
      if (t.motion) {
        spinTimer = setInterval(() => { spinIdx++; draw(); }, 100);
        spinTimer.unref?.();
      }
      const tick = async () => {
        if (stopped) return;
        try {
          const res = await pollFn();
          if (stopped) return;
          if (res?.done) {
            stopped = true;
            return resolve(res.value);
          }
          if (res?.status) statusText = res.status;
        } catch (err) {
          if (stopped) return;
          statusText = err?.message || 'retrying...';
        }
        draw();
        if (!stopped) {
          pollTimer = setTimeout(tick, intervalMs);
          pollTimer.unref?.();
        }
      };
      draw();
      tick();
    });
  } finally {
    stopped = true;
    clearInterval(spinTimer);
    clearTimeout(pollTimer);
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

export function startInlineSpinner(label, options = {}) {
  if (!canDraw()) return { stop() {}, update() {} };
  if (screenActive()) {
    const { stdin, stdout } = process;
    const t = screenTheme(), paint = screenPainter(stdout, t);
    let i = 0, stopped = false;
    function draw() {
      if (stopped) return;
      const w = columns(), h = stdout.rows || 24;
      paint(portalWaitFrame({ title: 'octra workspace', ...options, busy: true, status: label, spin: i++ }, t, w, h), w, h);
    }
    let attachedStdin = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      stdout.off('resize', draw);
      if (attachedStdin) {
        attachedStdin = false;
        stdin.off('data', onData);
        if (stdin.listenerCount('data') === 0) stdin.pause();
      }
    };
    let cancelledOnce = false;
    const onData = chunk => {
      if (stopped) return;
      const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
      if (str.includes('\x03')) {
        if (typeof options.onInterrupt === 'function' && !cancelledOnce) {
          cancelledOnce = true;
          options.onInterrupt();
          return;
        }
        stop();
        process.emit('SIGINT', 'SIGINT');
        if (process.listeners('SIGINT').every(fn => fn[Symbol.for('octra.signalCleanup')])) process.exit(130);
      }
    };
    if (stdin.isTTY && stdin.listenerCount('data') === 0) {
      attachedStdin = true;
      stdin.on('data', onData);
      stdin.resume();
    }
    stdout.on('resize', draw);
    draw();
    const timer = t.motion ? setInterval(draw, 100).unref() : null;
    return {
      update(text) { label = text; draw(); },
      stop
    };
  }
  const t = theme();
  let i = 0;
  const draw = () => process.stdout.write('\r\x1b[K' + fit('  ' + spinner(t, i++) + ' ' + t.muted(clean(label)), columns()));
  draw();
  const timer = t.motion ? setInterval(draw, 90).unref() : null;
  return { update(text) { label = text; draw(); }, stop(finalMsg = '') {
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
