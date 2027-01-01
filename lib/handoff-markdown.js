import { isUtf8 } from 'node:buffer';
import { basename, dirname } from 'node:path';
import { canonicalAgent, isLocalOnlyHandoff } from './agent-names.js';
import { sha256Hex } from './crypto-kdf.js';
import { ValidationError } from './errors.js';
import { clean } from './terminal-input.js';
export const CAPTURE_SCHEMA = 'egregore-capture/v1';
export const RECORD_BYTES = 2 * 1024 * 1024;
export function markdownText(input) {
  if (typeof input === 'string') {
    if (!input.isWellFormed() || input.includes('\0')) throw new ValidationError('expected UTF-8 markdown text');
    if (Buffer.byteLength(input, 'utf8') > RECORD_BYTES) throw new ValidationError('markdown exceeds the 2 MiB per-record limit');
    if (!input.trim()) throw new ValidationError('empty or invalid markdown');
    return input;
  }
  if (!Buffer.isBuffer(input) || !isUtf8(input) || input.includes(0)) throw new ValidationError('expected UTF-8 markdown text');
  if (input.length > RECORD_BYTES) throw new ValidationError('markdown exceeds the 2 MiB per-record limit');
  const text = input.toString('utf8');
  if (!text.trim()) throw new ValidationError('empty or invalid markdown');
  return text;
}
const line = s => clean(s).replace(/\s+/gu, ' ').trim();
const short = (s, n) => Array.from(line(s)).slice(0, n).join('');
const scalar = s => {
  const value = String(s || '').trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      return line(typeof parsed === 'string' ? parsed : value);
    } catch (err) {
      if (err instanceof SyntaxError) return line(value);
      throw err;
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return line(value.slice(1, -1).replaceAll("''", "'"));
  return line(value.replace(/\s+#.*$/, ''));
};
function fields(rows) {
  const meta = Object.create(null);
  const warnings = [];
  let start = 0;
  if (/^---\s*$/.test(rows[0])) {
    const end = rows.findIndex((s, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(s));
    if (end < 0) throw new ValidationError('unclosed markdown front matter');
    start = end + 1;
    for (let i = 1; i < end; i++) {
      const pair = rows[i].match(/^([a-zA-Z_][\w-]*):(?:[ \t]+(.*))?$/);
      if (!pair) continue;
      const key = pair[1].toLowerCase();
      let value = scalar(pair[2]);
      if (!value || /^[|>][-+]?$/.test(value)) {
        const nested = [];
        while (i + 1 < end && /^(?:[ \t]|- )/.test(rows[i + 1])) nested.push(scalar(rows[++i].trim().replace(/^-\s+/, '')));
        value = nested.join(value ? ' ' : ', ');
      }
      if (Object.hasOwn(meta, key)) {
        warnings.push('repeated field ' + key);
        if (key === 'tags' && value) meta.tags = meta.tags ? meta.tags + ', ' + value : value;
        else if (key === 'private' && /^(true|yes|1)$/i.test(value)) meta.private = 'true';
        else if (key === 'visibility' && value.toLowerCase() === 'local-only') meta.visibility = 'local-only';
      } else meta[key] = value;
    }
  }
  const header = Object.create(null);
  let [fence, heading, criteria, next, section] = ['', '', '', '', ''];
  for (let i = start; i < rows.length; i++) {
    const s = rows[i];
    const marker = s.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && s.trim() === marker) fence = '';
      continue;
    }
    if (fence) continue;
    if (!heading && s.startsWith('# ')) heading = line(s.slice(2).replace(/^handoff:\s*/i, ''));
    const label = s.match(/^(?:\*\*)?(author|from|to|for|date|project|intent|kind)(?:\*\*)?:(?:\*\*)?\s*(.*)$/i);
    if (label && i - start < 24) header[label[1].toLowerCase()] ||= line(label[2]);
    if (/^#+\s/.test(s)) {
      section = s
        .replace(/^#+\s*/, '')
        .toLowerCase()
        .trim();
      continue;
    }
    const wantDone = !criteria && (section === 'done when' || /done when:/i.test(s));
    const wantNext = !next && (section === 'next steps' || section === 'ask' || section === 'request');
    if (!wantDone && !wantNext) continue;
    const text = line(s.replace(/^(?:[-*]\s+|\d+\.\s+)?/, '').replaceAll('**', ''));
    if (!text) continue;
    if (section === 'done when') criteria ||= text;
    criteria ||= text.match(/^done when:\s*(.+)$/i)?.[1] || '';
    if (wantNext) next ||= text;
  }
  return { meta, header, heading, criteria, next, warnings };
}
export function parseHandoffMarkdown(input, { filename = '' } = {}) {
  const original = markdownText(input);
  const { meta, header, heading, criteria, next, warnings } = fields(original.replace(/^\uFEFF/, '').split(/\r\n?|\n/));
  const [name, month] = [basename(filename).replace(/\.md$/i, ''), basename(dirname(filename))];
  const stamped = name.match(/^(?:(\d{4}-\d\d)-)?(\d\d)-([^-]+)-/);
  const ym = stamped?.[1] || (/^\d{4}-\d\d$/.test(month) ? month : '');
  const author = header.author || header.from || meta.author || meta.from || stamped?.[3] || '';
  const [from, arrow] = author.split(/\s*→\s*/);
  const targets = [header.to, header.for, meta.to, meta.for, meta.addressed_to, arrow];
  const handle = s => scalar(s).replace(/^@/, '');
  const unpack = x => x.replace(/^\[|\]$/g, '').split(',');
  const route = x => unpack(x).map(handle).filter(Boolean);
  const routes = targets.filter(Boolean).map(route);
  if (new Set(routes.map(a => a.map(canonicalAgent).join(','))).size > 1) warnings.push('conflicting recipients');
  if (meta.capture_schema && meta.capture_schema !== CAPTURE_SCHEMA) warnings.push('unknown capture schema');
  const [recipients, intent] = [routes[0] || [], (header.intent || meta.intent || 'unclassified').toLowerCase()];
  const kind = header.kind || meta.kind || meta.type || 'handoff';
  const topic = heading || meta.topic || meta.title || line(name);
  const identity = { schema: meta.capture_schema || '', kind, topic, from: line(from), recipients };
  const date = header.date || meta.date || (ym && stamped ? ym + '-' + stamped[2] : '');
  const [project, claim] = [header.project || meta.project || '', meta.claim || meta.summary || ''];
  const doneWhen = meta.done_when || criteria;
  const job = { date, project, intent, status: meta.status || '', claim, ask: meta.ask || next, doneWhen };
  const local =
    routes.flat().some(x => canonicalAgent(x) === 'local') ||
    String(meta.visibility || '')
      .trim()
      .toLowerCase() === 'local-only';
  const isPrivate = local || /^(true|yes|1)$/i.test(meta.private || '') || /\blocal-only\b/i.test(meta.tags || '');
  const [bytes, sha256] = [Buffer.byteLength(original), sha256Hex(original)];
  return { ...identity, ...job, private: isPrivate, bytes, sha256, warnings };
}
const quote = s =>
  /^[a-zA-Z][a-zA-Z0-9._/-]*$/.test(s) && !/^(null|yes|no|true|false|on|off)$/i.test(s) ? s : JSON.stringify(line(s));
export function formatHandoffMarkdown(job, { date = '', intent = 'action', project = '' } = {}) {
  if (!job?.title || job.locked || job.result?.locked || job.timeline?.some(n => n.locked))
    throw new ValidationError('a readable handoff with its timeline is required');
  if (!['action', 'feedback', 'fyi'].includes(intent)) throw new ValidationError('intent must be action, feedback or fyi');
  const stamp = date || job.created_at?.slice(0, 10) || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d\d-\d\d$/.test(stamp)) throw new ValidationError('expected a YYYY-MM-DD handoff date');
  const topic = line(job.title);
  const state = job.result?.summary || job.summary || job.status || 'open';
  const next = (job.next_steps || []).filter(Boolean);
  const [from, addressed_to] = [quote(job.from_agent || 'owner'), quote(job.to_agent || 'any')];
  const meta = { capture_schema: CAPTURE_SCHEMA, capture_mode: 'addressed', kind: 'addressed', from, addressed_to };
  const target = { date: stamp, topic: quote(topic), intent, content_mode: 'generated' };
  const fields = { ...meta, ...target, claim: quote(short(state, 300)), ask: quote(short(next[0] || topic, 300)) };
  if (job.status) fields.status = quote(job.status);
  if (project) fields.project = quote(project);
  if (isLocalOnlyHandoff(job)) fields.private = 'true';
  const headers = Object.entries(fields).map(([k, v]) => k + ': ' + v);
  const rows = ['---', ...headers, '---', '', '# Handoff: ' + topic];
  if (job.summary) rows.push('', '## Briefing', '', job.summary);
  if (job.body && job.body !== job.summary) rows.push('', job.body);
  if (job.timeline?.length) {
    rows.push('', '## Progress', '');
    for (const n of job.timeline) {
      rows.push('- ' + line(n.agent || 'member') + ' · ' + n.body);
      for (const ref of n.refs || []) rows.push('  - ' + ref);
    }
  }
  if (job.result?.summary || job.result?.body)
    rows.push('', '## Current State', '', ...[job.result.summary, job.result.body].filter(Boolean));
  const refs = [...new Set([...(job.refs || []), ...(job.result?.refs || [])])];
  if (refs.length) rows.push('', '## Evidence', '', ...refs.map(x => '- ' + x));
  if (next.length) rows.push('', '## Next Steps', '', ...next.map(x => '- ' + x));
  if (job.ctx_slots?.length) rows.push('', '## Circle memory', '', ...job.ctx_slots.map(x => '- ' + x));
  return rows.join('\n') + '\n';
}
