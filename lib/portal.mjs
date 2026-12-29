import { canDraw, clean, columns, edit, field, fit, inputLine, pad, plain, readKeys, theme, width, wrap, CURSOR } from './terminal.mjs';

export const short = (text, head = 9, tail = 6, joiner = '…') => {
  const s = clean(text);
  return s.length > head + tail + joiner.length ? s.slice(0, head) + joiner + s.slice(-tail) : s;
};

export function orbit(t) {
  if (t.ascii) return [
    "        .-''''-.     +   ",
    "      .'        '.  _.-' ",
    "  +  /         _.-'  /   ",
    "    |    * .-'    |.'    ",
    "    |  .-'    *   |      ",
    "   .-'/          /    +  ",
    " .'  '._      _.'        ",
    "        '----'    .      ",
  ].map((s, i) => (i < 4 ? t.iris : t.sky)(s));
  const rows = [];
  const glints = new Map([['0,3', t.muted('·')], ['1,5', t.iris('✧')], ['2,1', t.sky('·')],
    ['0,20', t.gold('✦')], ['7,6', t.iris('·')], ['6,20', t.mint('✧')], ['5,23', t.sky('·')],
    ['3,13', t.gold('✦')], ['2,11', t.bright('·')], ['4,9', t.sky('·')]]);
  for (let y = 0; y < 8; y++) {
    let line = '';
    for (let x = 0; x < 25; x++) {
      const glint = glints.get(y + ',' + x);
      if (glint) { line += glint; continue; }
      let dots = 0, orbit = false;
      for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 2; dx++) {
        const u = 2 * x + dx - 24.5, v = 4 * y + dy - 15.5;
        const d = Math.hypot(u, v);
        const a = 0.922 * u - 0.388 * v, b = 0.388 * u + 0.922 * v;
        const r = Math.hypot(a / 25, b / 4.4);
        const path = Math.abs(r - 1) < 0.135 && (d > 14 || b > 0);
        const moon = Math.abs(d - 13.7) < 0.68 + (u + v + 20) / 48;
        if (path || (moon && !(b > 0 && Math.abs(r - 1) < 0.38))) {
          dots |= [[1, 8], [2, 16], [4, 32], [64, 128]][dy][dx];
          orbit ||= path;
        }
      }
      const ink = orbit ? t.mint : y < 3 ? t.iris : y < 6 ? t.sky : t.bright;
      line += dots ? ink(String.fromCodePoint(0x2800 + dots)) : ' ';
    }
    rows.push(line);
  }
  return rows;
}

export function renderOctraEmblem({ version = '', subtitle = '', meta = '', t = theme(), w = columns(), h = process.stdout.rows || 24 } = {}) {
  const title = t.iris(t.star) + ' ' + t.title('octra') + (version ? t.muted('  v' + clean(version)) : '');
  const lines = [title];
  const full = w >= 64 && h >= 18;
  const bodyW = Math.max(1, Math.min(58, w - (full ? 33 : 4)));
  if (subtitle) lines.push('', ...wrap(subtitle, bodyW).map(s => t.sky(s)));
  if (meta) lines.push(...wrap(meta, bodyW).map(s => t.muted(s)));
  if (!full) return ['', ...lines.filter(Boolean).map(s => fit('  ' + s, w)), ''];
  const art = orbit(t), top = Math.max(0, Math.floor((art.length - lines.length) / 2));
  return ['', ...Array.from({ length: Math.max(art.length, lines.length) }, (_, i) =>
    '  ' + pad(art[i] || '', 25) + '    ' + (lines[i - top] || '')), ''];
}

export function clearScreen() {
  if (canDraw()) process.stdout.write('\x1b[2J\x1b[H');
}
export function printUnlockPortal({ version = '', workspace = '', network = '', circleId = '' } = {}) {
  clearScreen();
  const t = theme();
  const meta = [network, circleId && 'circle ' + short(circleId, 10, 6, t.more)].filter(Boolean).join(' ' + t.dot + ' ');
  console.log(renderOctraEmblem({ version, subtitle: workspace || 'unlock your workspace', meta }).join('\n'));
  console.log('  ' + t.rule(Math.min(74, columns() - 4)) + '\n');
}

export const spinner = (t, index) => t.sky((t.ascii ? '|/-\\' : '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏')[t.motion ? index % (t.ascii ? 4 : 10) : 0]);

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
