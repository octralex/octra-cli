import { clean, plain, width } from './terminal-input.js';
const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n]+(?:\*(?!\*)[^*\n]*)*)\*\*/g;
export function parseInlineSpans(line) {
  const src = String(line || '');
  const out = [];
  let last = 0;
  for (const m of src.matchAll(INLINE_RE)) {
    if (m.index > last) out.push({ text: clean(src.slice(last, m.index)), style: 'plain' });
    if (m[1] !== undefined) out.push({ text: clean(m[1]), style: 'code' });
    else if (m[2] !== undefined) out.push({ text: clean(m[2]), style: 'bold' });
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push({ text: clean(src.slice(last)), style: 'plain' });
  return out.filter(s => s.text);
}
function paintSpan(span, t) {
  if (span.style === 'bold') return t.strong(t.bright(span.text));
  if (span.style === 'code') return t.sky(span.text);
  return t.bright(span.text);
}
function toTokens(spans) {
  const tokens = [];
  let cluster = null;
  for (const span of spans) {
    for (const piece of span.text.match(/\S+|\s+/g) || []) {
      if (/^\s+$/.test(piece)) {
        if (cluster) {
          tokens.push({ space: false, parts: cluster });
          cluster = null;
        }
        tokens.push({ space: true, parts: [{ text: ' ', style: 'plain' }] });
      } else {
        cluster ||= [];
        cluster.push({ text: piece, style: span.style });
      }
    }
  }
  if (cluster) tokens.push({ space: false, parts: cluster });
  return tokens;
}
function wrapStyledSpans(spans, maxW, t, firstPrefix = '', contPrefix = '') {
  const tokens = toTokens(spans);
  const [firstW, contW] = [width(plain(firstPrefix)), width(plain(contPrefix))];
  const lines = [];
  let [parts, curW] = [[], 0];
  const limit = () => Math.max(1, maxW - (lines.length ? contW : firstW));
  const flush = () => {
    while (parts.length && parts.at(-1).style === 'plain' && /^\s+$/.test(parts.at(-1).text)) parts.pop();
    const prefix = lines.length ? contPrefix : firstPrefix;
    lines.push(prefix + parts.map(p => paintSpan(p, t)).join(''));
    [parts, curW] = [[], 0];
  };
  const pushHard = clusterParts => {
    for (const part of clusterParts) {
      let chunk = '';
      for (const ch of Array.from(part.text)) {
        const cw = width(ch);
        if (curW > 0 && curW + cw > limit()) {
          if (chunk) parts.push({ text: chunk, style: part.style });
          chunk = '';
          flush();
        }
        chunk += ch;
        curW += cw;
      }
      if (chunk) parts.push({ text: chunk, style: part.style });
    }
  };
  for (const tok of tokens) {
    if (tok.space) {
      if (curW === 0) continue;
      if (curW + 1 <= limit()) {
        parts.push(tok.parts[0]);
        curW += 1;
      }
      continue;
    }
    const tw = tok.parts.reduce((sum, p) => sum + width(p.text), 0);
    if (curW > 0 && curW + tw > limit()) flush();
    if (tw > limit()) pushHard(tok.parts);
    else {
      parts.push(...tok.parts);
      curW += tw;
    }
  }
  if (parts.length || !lines.length) flush();
  return lines;
}
function parseHeading(raw) {
  let i = 0;
  while (i < 3 && i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
  let hashes = 0;
  while (hashes < 6 && i + hashes < raw.length && raw[i + hashes] === '#') hashes++;
  if (!hashes) return null;
  let j = i + hashes;
  if (j >= raw.length || (raw[j] !== ' ' && raw[j] !== '\t')) return null;
  while (j < raw.length && (raw[j] === ' ' || raw[j] === '\t')) j++;
  let end = raw.length;
  while (end > j && (raw[end - 1] === ' ' || raw[end - 1] === '\t')) end--;
  while (end > j && raw[end - 1] === '#') end--;
  while (end > j && (raw[end - 1] === ' ' || raw[end - 1] === '\t')) end--;
  return end > j ? raw.slice(j, end) : null;
}
function parseBullet(raw) {
  let i = 0;
  while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
  if (i >= raw.length || (raw[i] !== '-' && raw[i] !== '*' && raw[i] !== '•')) return null;
  let j = i + 1;
  if (j >= raw.length || (raw[j] !== ' ' && raw[j] !== '\t')) return null;
  while (j < raw.length && (raw[j] === ' ' || raw[j] === '\t')) j++;
  const body = raw.slice(j).trimEnd();
  return body ? { indentLen: i, body } : null;
}
function wrapCodeLine(raw, maxW, t) {
  const code = clean(raw);
  if (!code) return [''];
  const limit = Math.max(1, maxW - 2);
  const lines = [];
  let [cur, curW] = ['', 0];
  for (const ch of Array.from(code)) {
    const cw = width(ch);
    if (curW > 0 && curW + cw > limit) {
      lines.push('  ' + t.sky(cur));
      [cur, curW] = ['', 0];
    }
    cur += ch;
    curW += cw;
  }
  lines.push('  ' + t.sky(cur));
  return lines;
}
export function formatAgentMessage(text, t, w) {
  const maxW = Math.max(1, w);
  const rawLines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const out = [];
  let inFence = false;
  for (const raw of rawLines) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(...wrapCodeLine(raw, maxW, t));
      continue;
    }
    if (!raw.trim()) {
      out.push('');
      continue;
    }
    const headingText = parseHeading(raw);
    if (headingText) {
      const stripped =
        headingText.startsWith('**') && headingText.endsWith('**') && headingText.length > 4
          ? headingText.slice(2, -2)
          : headingText;
      const title = clean(stripped);
      const spans = [{ text: title, style: 'plain' }];
      const wrapped = wrapStyledSpans(spans, maxW, { ...t, bright: s => t.strong(t.title(s)) });
      out.push(...wrapped);
      continue;
    }
    const bullet = parseBullet(raw);
    if (bullet) {
      const indent = ' '.repeat(Math.min(4, bullet.indentLen));
      const mark = t.ascii ? '- ' : '• ';
      const spans = parseInlineSpans(bullet.body);
      out.push(...wrapStyledSpans(spans, maxW, t, indent + t.sky(mark), indent + '  '));
      continue;
    }
    const spans = parseInlineSpans(raw);
    out.push(...(spans.length ? wrapStyledSpans(spans, maxW, t) : ['']));
  }
  return out;
}
