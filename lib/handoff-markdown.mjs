import { isUtf8 } from 'node:buffer';
import { basename, dirname } from 'node:path';
import { canonicalAgent } from './agent-names.mjs';
import { sha256Hex } from './crypto.mjs';
import { clean } from './terminal.mjs';

export const CAPTURE_SCHEMA = 'egregore-capture/v1';
export const RECORD_BYTES = 2 * 1024 * 1024;

export function markdownText(input) {
  const buf = typeof input === 'string' ? Buffer.from(input) : input;
  if (!Buffer.isBuffer(buf) || !isUtf8(buf) || buf.includes(0)) throw new Error('expected UTF-8 Markdown text');
  if (buf.length > RECORD_BYTES) throw new Error('Markdown exceeds the 2 MiB per-record limit');
  const text = buf.toString('utf8');
  if (!text.trim() || (typeof input === 'string' && input !== text)) throw new Error('empty or invalid Markdown');
  return text;
}

const line = s => clean(s).replace(/\s+/gu, ' ').trim();
const short = (s, n) => Array.from(line(s)).slice(0, n).join('');
const scalar = s => {
  const value = String(s || '').trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return line(JSON.parse(value)); } catch {}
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
    if (end < 0) throw new Error('unclosed Markdown front matter');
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
      if (Object.hasOwn(meta, key)) warnings.push('repeated field ' + key);
      else meta[key] = value;
    }
  }
  const header = Object.create(null);
  let fence = '', heading = '', criteria = '', next = '', section = '';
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
      section = s.replace(/^#+\s*/, '').toLowerCase().trim();
      continue;
    }
    const text = line(s.replace(/^(?:[-*]\s+|\d+\.\s+)?/, '').replaceAll('**', ''));
    if (!text) continue;
    if (section === 'done when') criteria ||= text;
    criteria ||= text.match(/^done when:\s*(.+)$/i)?.[1] || '';
    if (/^(?:next steps|ask|request)$/.test(section)) next ||= text;
  }
  return { meta, header, heading, criteria, next, warnings };
}

export function parseHandoffMarkdown(input, { filename = '' } = {}) {
  const original = markdownText(input);
  const { meta, header, heading, criteria, next, warnings } = fields(original.replace(/^\uFEFF/, '').split(/\r\n?|\n/));
  const name = basename(filename).replace(/\.md$/i, '');
  const month = basename(dirname(filename));
  const stamped = name.match(/^(?:(\d{4}-\d\d)-)?(\d\d)-([^-]+)-/);
  const ym = stamped?.[1] || (/^\d{4}-\d\d$/.test(month) ? month : '');
  const author = header.author || header.from || meta.author || meta.from || stamped?.[3] || '';
  const [from, arrow] = author.split(/\s*→\s*/);
  const routes = [header.to, header.for, meta.to, meta.for, meta.addressed_to, arrow]
    .filter(Boolean).map(x => x.replace(/^\[|\]$/g, '').split(',').map(s => scalar(s).replace(/^@/, '')).filter(Boolean));
  if (new Set(routes.map(a => a.map(canonicalAgent).join(','))).size > 1) warnings.push('conflicting recipients');
  if (meta.capture_schema && meta.capture_schema !== CAPTURE_SCHEMA) warnings.push('unknown capture schema');
  const recipients = routes[0] || [];
  const intent = (header.intent || meta.intent || 'unclassified').toLowerCase();
  return {
    schema: meta.capture_schema || '', kind: header.kind || meta.kind || meta.type || 'handoff',
    topic: heading || meta.topic || meta.title || line(name), from: line(from), recipients,
    date: header.date || meta.date || (ym && stamped ? ym + '-' + stamped[2] : ''),
    project: header.project || meta.project || '', intent, status: meta.status || '',
    claim: meta.claim || meta.summary || '', ask: meta.ask || next, doneWhen: meta.done_when || criteria,
    private: /^(true|yes|1)$/i.test(meta.private || '') || routes.flat().some(x => canonicalAgent(x) === 'local')
      || /\blocal-only\b/i.test(meta.tags || '') || meta.visibility === 'local-only',
    bytes: Buffer.byteLength(original), sha256: sha256Hex(original), warnings
  };
}

const quote = s => /^[a-zA-Z][a-zA-Z0-9._/-]*$/.test(s) && !/^(null|yes|no|true|false|on|off)$/i.test(s)
  ? s : JSON.stringify(line(s));

export function formatHandoffMarkdown(job, { date = '', intent = 'action', project = '' } = {}) {
  if (!job?.title || job.locked || job.result?.locked || job.timeline?.some(n => n.locked)) throw new Error('a readable handoff with its timeline is required');
  if (!['action', 'feedback', 'fyi'].includes(intent)) throw new Error('intent must be action, feedback or fyi');
  const stamp = date || job.created_at?.slice(0, 10) || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d\d-\d\d$/.test(stamp)) throw new Error('expected a YYYY-MM-DD handoff date');
  const topic = line(job.title);
  const state = job.result?.summary || job.summary || job.status || 'open';
  const next = (job.next_steps || []).filter(Boolean);
  const rows = [
    '---', 'capture_schema: ' + CAPTURE_SCHEMA, 'capture_mode: addressed', 'kind: addressed',
    'from: ' + quote(job.from_agent || 'owner'), 'addressed_to: ' + quote(job.to_agent || 'any'),
    'date: ' + stamp, 'topic: ' + quote(topic), 'intent: ' + intent, 'content_mode: generated',
    'claim: ' + quote(short(state, 300)), 'ask: ' + quote(short(next[0] || topic, 300)),
    ...(job.status ? ['status: ' + quote(job.status)] : []),
    ...(project ? ['project: ' + quote(project)] : []),
    ...(job.private || job.to_agent === 'local' ? ['private: true'] : []),
    '---', '', '# Handoff: ' + topic
  ];
  if (job.summary) rows.push('', '## Briefing', '', job.summary);
  if (job.body && job.body !== job.summary) rows.push('', job.body);
  if (job.timeline?.length) {
    rows.push('', '## Progress', '');
    for (const n of job.timeline) {
      rows.push('- ' + line(n.agent || 'member') + ' · ' + n.body);
      for (const ref of n.refs || []) rows.push('  - ' + ref);
    }
  }
  if (job.result?.summary || job.result?.body) rows.push('', '## Current State', '', ...[job.result.summary, job.result.body].filter(Boolean));
  const refs = [...new Set([...(job.refs || []), ...(job.result?.refs || [])])];
  if (refs.length) rows.push('', '## Evidence', '', ...refs.map(x => '- ' + x));
  if (next.length) rows.push('', '## Next Steps', '', ...next.map(x => '- ' + x));
  if (job.ctx_slots?.length) rows.push('', '## Circle memory', '', ...job.ctx_slots.map(x => '- ' + x));
  return rows.join('\n') + '\n';
}
