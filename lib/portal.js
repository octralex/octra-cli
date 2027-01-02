import { OctraError, errorMessage, ValidationError } from './errors.js';
import * as term from './terminal.js';
import * as grid from './screen-layout.js';
import { circleMark, ringMotion } from './ring.js';
export function renderOctraEmblem(options = {}) {
  const { version = '', subtitle = '', meta = '', t = term.theme(), w = term.columns(), h = process.stdout.rows || 24 } = options;
  const art = w >= 54 && h >= 16 ? circleMark(t, h >= 22 ? 6 : 5) : [];
  const left = art.length ? term.width(art[0]) + 4 : 0;
  const lines = [grid.brand(t) + (version ? t.muted('  v' + term.clean(version)) : '')];
  const inner = Math.max(2, w - left - 4);
  if (subtitle) lines.push('', ...term.wrap(subtitle, inner).map(t.bright));
  if (meta) lines.push(...term.wrap(meta, inner).map(t.muted));
  const top = Math.max(0, Math.floor((art.length - lines.length) / 2));
  const row = i => term.fit('  ' + term.pad(art[i] || '', left) + (lines[i - top] || ''), w);
  return ['', ...Array.from({ length: Math.max(art.length, lines.length + top) }, (_, i) => row(i)), ''];
}
export const setupChoiceIds = ['local', 'circle', 'join', 'demo'];
export const setupShortLabels = ['local', 'circle', 'join', 'demo'];
export const setupChoices = [
  [
    'create local workspace',
    'free, instant, encrypted on this device',
    'no account, coins, or setup fees needed. starts right away with an encrypted workspace, AI agents, and built-in wallet.'
  ],
  [
    'create encrypted circle',
    'encrypted cloud backup, multi-device, teams',
    'end-to-end encrypted on this device before saving to octra. syncs across devices and teammates. uses a small amount of OCT.'
  ],
  [
    'restore or join',
    'encrypted backup file or circle password',
    'open an existing encrypted local backup or encrypted circle on this device without syncing full chat.'
  ],
  ['explore offline', 'sample workspace, nothing saved', 'no account, funds or network connection required.']
];
export function portalFrame(state, t, w, h, ring = {}) {
  if (!grid.fitsScreen(w, h)) return grid.resizeNotice(w, h);
  const [setup, g] = [state.mode === 'setup', grid.geometry(w, h)];
  const { inner, room } = g;
  const head = grid.portalHeader(t, g.inner, state);
  const keys = setup
    ? { [t.keys]: 'choose', enter: 'continue', esc: 'quit', ['1-' + setupChoices.length]: 'jump' }
    : { enter: 'unlock', esc: state.allowBack ? 'workspaces' : 'quit', 'ctrl+u': 'clear' };
  const [hints, content] = [grid.shortcuts(t, inner, Object.entries(keys)), []];
  const text = s => content.push(term.center(t.clip(s, inner), inner));
  if (setup) {
    if (room >= 8)
      content.push(
        term.center(
          t.clip(
            t.bright(inner >= 48 ? 'encrypted agents, wallets and secrets on octra' : 'your encrypted octra workspace'),
            inner
          ),
          inner
        ),
        ''
      );
    const notes = setupChoices.map(([, , note]) => term.wrap(note, inner));
    const reserve = Math.max(...notes.map(n => n.length));
    const options = setupChoices.map(([title, hint], i) => ({
      label: term.width(title) + 5 <= inner ? title : setupShortLabels[i],
      hint
    }));
    const { rows, index } = grid.choicesLayout(t, options, state.choice, inner, inner >= 20);
    const available = room - content.length - rows.length;
    const showNote = room >= 7 && available > reserve;
    const spaced = available - (showNote ? reserve + 1 : 0) >= rows.length - 1;
    content.push(...rows.flatMap((row, i) => (spaced && i ? ['', row] : [row])));
    if (showNote) {
      content.push('');
      for (let i = 0; i < reserve; i++) text(t.muted(notes[index][i] || ''));
    }
  } else {
    text(t.title('unlock ' + term.clean(state.workspace || 'workspace')));
    if (room >= 5 && state.circleId) text(t.muted(grid.short(state.circleId, 9, 6, t.more)));
    if (room >= 6) content.push('');
    const lead = t.bright(inner < 36 ? 'password' : 'workspace password') + ' ' + t.sky(t.arrow) + ' ';
    content.push(lead + term.inputLine(t, state.field, inner - term.width(lead), '', true), t.rule(inner));
    if (room > content.length) text(t.rose(term.clean(state.error || '')));
  }
  const free = room - content.length;
  const radius = Math.min(15, Math.floor(inner / 2), free - (free >= 10 ? 4 : free >= 8 ? 3 : 1));
  const art = free < 5 ? [] : ring.tiles ? ring.tiles(radius) : circleMark(t, radius);
  const body = [...art.map(row => term.center(row, inner)), ...(art.length ? (free > 8 ? ['', ''] : ['']) : []), ...content];
  const offset = Math.max(0, Math.floor((room - body.length) / 2));
  if (art.length) Object.assign(ring, { x: g.margin + Math.floor((inner - 2 * radius) / 2), y: g.edge + offset });
  return grid.chrome(t, g, head, [...Array(offset).fill(''), ...body], hints);
}
function movePage(metrics, name) {
  if (!['pageup', 'pagedown', 'wheelup', 'wheeldown'].includes(name)) return false;
  const by = name.endsWith('up') ? -metrics.pageStep : metrics.pageStep;
  metrics.scroll = grid.clamp(metrics.scroll + by, 0, metrics.lastPage);
  return true;
}
export const backToWelcome = () => new OctraError('OCTRA_WELCOME', 'return to welcome');
async function promptScreen(state, frame, handle, { cancel = 'setup cancelled', start, reset = true } = {}) {
  const { stdout, t, paint } = term.screenTools();
  const ring = frame === portalFrame ? ringMotion(t, stdout, paint) : null;
  const metrics = { scroll: 0, lastPage: 0, pageStep: 1 };
  let size, leave, cleanup, stop;
  const draw = () => {
    const [w, h] = [term.columns(), stdout.rows || 24];
    if (reset && size !== w + 'x' + h) metrics.scroll = 0;
    [size, state.scroll] = [w + 'x' + h, metrics.scroll];
    const render = box => frame(state, t, w, h, box);
    paint(ring ? ring.render(render, Boolean(state.field.text)) : render(metrics), w, h);
  };
  try {
    return await new Promise((resolve, reject) => {
      const abort = () => reject(new OctraError('ERR_CANCELLED', cancel));
      leave = term.enterScreen(key => {
        if (['interrupt', 'eof'].includes(key.name)) return abort();
        if (!start && !isExit(key, state) && !grid.fitsScreen(term.columns(), stdout.rows || 24)) return;
        if (key.name === 'linefeed') key.name = 'enter';
        handle(key, { resolve, reject, abort, draw, metrics });
      });
      cleanup = term.screenEvents(abort, draw, false);
      draw();
      stop = start?.(resolve, draw, t);
    });
  } finally {
    if (state.field) state.field.text = '';
    if (state.inputState) state.inputState.text = '';
    for (const fn of [stop, () => ring?.stop(), leave, cleanup]) fn?.();
  }
}
const isExit = ({ name, text }, state) => name === 'esc' || (text === 'q' && (state.reader || state.escapeValue === 'exit'));
function selectKey(key, index, count) {
  if (['up', 'backtab', 'left'].includes(key.name) || key.text === 'k') return (index + count - 1) % count;
  if (['down', 'tab', 'right'].includes(key.name) || key.text === 'j') return (index + 1) % count;
  const digit = Number(key.text);
  return count <= 9 && /^[1-9]$/.test(key.text) && digit <= count ? digit - 1 : index;
}
export function openPortal(options) {
  const state = { ...options, choice: 0, field: term.field(), error: '' },
    setup = state.mode === 'setup';
  const handle = (key, { draw, resolve, abort }) => {
    if (key.name === 'esc') return abort();
    if (key.name === 'enter') return resolve(setup ? setupChoiceIds[state.choice] : state.field.text);
    if (setup) state.choice = selectKey(key, state.choice, setupChoices.length);
    else {
      const err = term.editLine(state.field, key);
      if (err !== null) state.error = err;
    }
    draw();
  };
  return promptScreen(state, portalFrame, handle, { cancel: setup ? 'setup cancelled' : 'cancelled' });
}
export async function portalSelect(options = {}) {
  const { choices = [], initial = 0, reader, escapeValue, allowBack } = options;
  const opts = choices.filter(Boolean);
  if (!reader && !opts.length) throw new ValidationError('no choices available');
  const state = { ...options, choices: opts, index: grid.clamp(initial, 0, opts.length - 1) };
  return promptScreen(state, grid.portalSelectFrame, (key, { draw, metrics, resolve, reject, abort }) => {
    const { name } = key;
    if (isExit(key, state))
      return reader || escapeValue !== undefined
        ? resolve(reader ? undefined : escapeValue)
        : allowBack
          ? reject(backToWelcome())
          : abort();
    if (reader) {
      if (name === 'up' || key.text === 'k') metrics.scroll = Math.max(0, metrics.scroll - 1);
      else if (name === 'down' || key.text === 'j') metrics.scroll = Math.min(metrics.lastPage, metrics.scroll + 1);
      else if (name === 'home' || name === 'end') metrics.scroll = name === 'home' ? 0 : metrics.lastPage;
      else if (name === 'enter' || key.text === ' ') {
        if (metrics.scroll >= metrics.lastPage) return resolve();
        movePage(metrics, 'pagedown');
      } else movePage(metrics, name);
      return draw();
    }
    if (name === 'enter') return term.reviewNext(metrics, opts[state.index].review) ? draw() : resolve(opts[state.index].value);
    const prior = state.index;
    if (!movePage(metrics, name)) state.index = selectKey(key, prior, opts.length);
    if (prior !== state.index) metrics.scroll = Math.min(metrics.scroll, metrics.sharedRows);
    draw();
  });
}
export function portalInput(options = {}) {
  const { review, allowBack, backToMenu } = options;
  const inputState = term.field();
  const state = { ...options, inputState, error: '' };
  const handle = (key, { draw, metrics, resolve, reject, abort }) => {
    const { name } = key;
    if (name === 'esc' && backToMenu) return resolve(null);
    if (name === 'esc') return allowBack ? reject(backToWelcome()) : abort();
    if (name === 'enter') {
      if (term.reviewNext(metrics, review && inputState.text)) return draw();
      metrics.scroll = 0;
      const { value, error } = term.inputValue(inputState, state);
      if (!error) return resolve(value);
      state.error = error;
    } else if (!movePage(metrics, name)) {
      const err = term.editLine(inputState, key);
      if (err !== null) state.error = err;
    }
    draw();
  };
  return promptScreen(state, grid.portalInputFrame, handle, { reset: review });
}
export async function portalWait(options = {}) {
  const { allowBack, pollFn, intervalMs = 3000, initialStatus = 'checking...' } = options;
  const state = { ...options, status: initialStatus, spin: 0 };
  function handle({ name }, { draw, metrics, resolve, abort }) {
    if (name === 'esc') return allowBack ? resolve(null) : abort();
    if (movePage(metrics, name)) draw();
  }
  function start(resolve, draw, t) {
    let stopped = false,
      timer;
    const spin = t.motion && setInterval(term.advanceSpinner, 100, state, draw).unref();
    const tick = async () => {
      try {
        const res = await pollFn();
        if (stopped) return;
        if (res?.done) return resolve(res.value);
        if (res?.status) state.status = res.status;
      } catch (err) {
        if (stopped) return;
        state.status = errorMessage(err);
      }
      draw();
      timer = setTimeout(tick, intervalMs).unref();
    };
    tick();
    return () => ((stopped = true), clearInterval(spin), clearTimeout(timer));
  }
  return promptScreen(state, grid.portalWaitFrame, handle, { cancel: 'setup paused', reset: false, start });
}
export function promptUnlock(options) {
  if (term.canDraw() && !options.forceRepl) return openPortal({ ...options, mode: 'unlock' });
  return (printUnlockPortal(options), term.promptPassword('  workspace password'));
}
export const clearScreen = () => term.canDraw() && process.stdout.write('\x1b[2J\x1b[H');
export function printUnlockPortal({ version = '', workspace = '', network = '', circleId = '', forceRepl = false } = {}) {
  if (!forceRepl) clearScreen();
  const t = term.theme();
  const idTag = circleId
    ? (String(circleId).startsWith('local:') ? 'workspace ' : 'circle ') + grid.short(circleId, 10, 6, t.more)
    : '';
  const meta = [network, idTag].filter(Boolean).join('   ');
  console.log(renderOctraEmblem({ version, subtitle: workspace || 'unlock your workspace', meta }).join('\n'));
  console.log('  ' + t.rule(Math.min(74, term.columns() - 4)) + '\n');
}
export { short, brand, portalSelectFrame, portalWaitFrame, portalInputFrame } from './screen-layout.js';
export { promptPassword, spinner } from './terminal.js';
export const startInlineSpinner = (label, opts = {}) => term.busyIndicator(label, opts, grid.portalWaitFrame);
export async function withSpinner(label, options, fn, enabled = true) {
  const spin = enabled ? startInlineSpinner(label, options) : null;
  try {
    return await fn(spin);
  } finally {
    spin?.stop();
  }
}
