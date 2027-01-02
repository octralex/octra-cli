import { estimatedRecordBytes, prepareSpace } from './circle-storage.js';
import { isLocalOnlyContext, isLocalOnlyHandoff, LOCAL_ONLY_TAG } from './agent-names.js';
import { sha256Hex, ensure } from './crypto-kdf.js';
import { ProtocolError } from './errors.js';
import { markdownText } from './handoff-markdown.js';
import { clean } from './terminal.js';
const proto = (ok, msg) => ensure(ok, msg, ProtocolError);
const kinds = {
  decision: ['memory', 'recorded'],
  finding: ['findings', 'recorded'],
  pattern: ['patterns', 'recorded'],
  question: ['questions', 'pending'],
  quest: ['quests', 'active'],
  todo: ['todos', 'open']
};
const updates = {
  question: { answer: ['Answer', 'answered'] },
  quest: { note: ['Contribution', 'active'], done: ['Resolution', 'completed'] },
  todo: { done: ['Result', 'done'], cancel: ['Cancelled', 'cancelled'] }
};
const line = s => clean(s).replace(/\s+/gu, ' ').trim();
const safe = s =>
  line(s)
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .toLowerCase()
    .replace(/^-|-$/g, '')
    .slice(0, 42) || 'note';
const [yaml, before] = [s => JSON.stringify(line(s)), note => note?.rev || 0];
const status = note => note?.body?.match(/^status:\s*([a-z-]+)$/m)?.[1] || '';
const kindOf = note => (note?.tags || []).find(k => Object.hasOwn(kinds, k)) || 'note';
export async function planEntry(client, fields) {
  const [author, date, op] = [line(client.handle || 'owner'), new Date().toISOString().slice(0, 10), fields.op || 'add'];
  const content = markdownText(fields.text || '').trim();
  let slot, title, body, tags, prior, kind;
  if (op === 'add') {
    kind = fields.kind;
    proto(Object.hasOwn(kinds, kind), 'choose decision, finding, pattern, question, quest or todo');
    const [folder, initial] = kinds[kind],
      to = line(fields.to || '').replace(/^@/, '');
    ensure(kind !== 'question' || /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u.test(to), 'choose a recipient with --to');
    title = line(fields.title || Array.from(content.split('\n')[0]).slice(0, 86).join(''));
    ensure(title && title.length <= 200, 'use a short title');
    const localOnly = kind === 'todo' || Boolean(fields.private);
    const key = sha256Hex(JSON.stringify([kind, author, title, to, content, localOnly])).slice(0, 12);
    slot = kind === 'decision' ? 'memory/decisions' : `${folder}/${date}-${safe(title)}-${key}`;
    prior = await client.getContext(slot);
    ensure(!prior?.locked, 'record is locked. unlock or rotate keys before updating.');
    ensure(!prior?.archived, 'record was archived. choose a new title.');
    tags = [kind, ...(localOnly ? [LOCAL_ONLY_TAG] : [])];
    if (kind === 'decision') {
      ensure(!localOnly, 'use a private note for a personal decision');
      title = prior?.title || 'decision log';
      tags = prior?.tags || ['memory', 'decisions'];
      const entry = `- ${date}: ${line(content)}`;
      if (prior?.body?.split('\n').includes(entry)) return { slot, existing: true, writes: 0 };
      body = (prior?.body?.trimEnd() || '# decision log\n') + '\n' + entry + '\n';
    } else {
      if (prior) return { slot, existing: true, writes: 0 };
      const hdr = { kind, title: yaml(title), from: yaml(author), ...(kind === 'question' && { to: yaml(to) }), date };
      const headers = { ...hdr, status: initial, ...(localOnly && { private: true }) };
      const meta = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n');
      const heading = (kind === 'question' ? 'Question: ' : '') + title;
      const q = ['question', 'quest'].includes(kind) ? '\n\n## Question' : '';
      body = `---\n${meta}\n---\n\n# ${heading}${q}\n\n${content}\n`;
    }
  } else {
    slot = fields.slot;
    ensure(/^(questions|quests|todos)\/[^/]+$/.test(slot || ''), 'choose a question, quest or todo slot');
    prior = await client.getContext(slot);
    ensure(!prior?.locked, 'record is locked. unlock or rotate keys before updating.');
    kind = kindOf(prior);
    ensure(prior && !prior.archived && updates[kind] && Object.hasOwn(updates[kind], op), 'this record cannot take that action');
    ensure(status(prior) === kinds[kind][1], 'this record is already closed');
    const [section, next] = updates[kind][op];
    [title, tags] = [prior.title, prior.tags];
    const entry = `## ${section}\n\n**From**: ${author}\n**Date**: ${date}\n\n${content}\n`;
    if (prior.body.endsWith(entry)) return { slot, existing: true, writes: 0 };
    body = prior.body.replace(/^status:\s*[a-z-]+$/m, 'status: ' + next).trimEnd() + '\n\n' + entry;
  }
  const revision = before(prior),
    write = { slot, body: markdownText(body), title, agent: author, tags, expectedRev: revision, pin: Boolean(prior?.pinned) };
  const confirm = sha256Hex(JSON.stringify([client.workspaceId || client.circleId, write])).slice(0, 16);
  const localMode = client?.workspaceMode === 'local';
  const visibility = isLocalOnlyContext(write)
    ? localMode
      ? 'you and @local only (this device)'
      : 'local tools and circle members'
    : localMode
      ? 'connected agents on this device'
      : 'shared with agents';
  return { slot, kind, op, title, revision, visibility, text: content, confirm, write };
}
export async function saveEntry(client, fields, onReceipt = null) {
  const { write, ...plan } = await planEntry(client, fields);
  if (plan.existing || !fields.confirm) return plan;
  ensure(fields.confirm === plan.confirm, 'record changed. review the new revision.');
  const expansion = await prepareSpace(client, estimatedRecordBytes(write.body), fields);
  if (expansion) {
    const moved = await planEntry(client, fields);
    const same = moved.write?.body === write.body && moved.write.title === write.title;
    const sameTags = same && JSON.stringify(moved.write.tags) === JSON.stringify(write.tags);
    ensure(!moved.existing && sameTags, 'record changed during expansion. review the new revision.');
    write.expectedRev = moved.revision;
  }
  const saved = await client.putContext({ ...write, onReceipt });
  const read = await client.getContext(plan.slot);
  proto(read?.sha256 === sha256Hex(write.body), 'reopen the record to check the latest writer');
  const out = { slot: plan.slot, title: plan.title, revision: saved.rev, tx_hash: saved.tx_hash };
  return { ...out, writes: saved.blob_ids.length + 1, expansion };
}
function citation(source, title, text, kind, state, date, query, localOnly) {
  const terms = [...new Set(line(query).toLowerCase().split(' ').filter(Boolean))];
  const lines = String(text || '').split(/\r?\n/);
  const hay = [source, title, kind, state, ...lines].join('\n').toLowerCase();
  if (!terms.every(term => hay.includes(term))) return null;
  let at = -1,
    best = 0;
  const phrase = terms.join(' ');
  if (terms.length)
    for (const [i, s] of lines.entries()) {
      const lower = s.toLowerCase();
      const score = lower.includes(phrase) ? terms.length + 1 : terms.filter(t => lower.includes(t)).length;
      if (score > 0 && score >= best) [at, best] = [i, score];
    }
  if (at < 0) at = lines.findIndex(s => s.trim() && !/^(---|#|[a-z_]+: )/.test(s));
  const excerpt = at < 0 ? '' : Array.from(line(lines[at])).slice(0, 200).join('');
  return { source, title, kind, status: state, date: date || '', local_only: localOnly, line: at < 0 ? null : at + 1, excerpt };
}
export async function searchRecords(
  client,
  { query = '', history = false, limit = 30, pending = false, sharedOnly = false } = {}
) {
  proto(Number.isSafeInteger(limit) && limit >= 1 && limit <= 500, 'limit must be 1 to 500');
  const [found, seen] = [[], new Set()];
  const add = row => {
    if (!row || (sharedOnly && row.local_only) || (pending && !['active', 'pending', 'open', 'claimed'].includes(row.status)))
      return;
    found.push(row);
  };
  for await (const part of client.workspaceHistory()) {
    const jobs = await part.listHandoffs({ status: 'all', limit: 100000 });
    ensure(!jobs.truncated, 'incomplete handoff list');
    for (const h of jobs.handoffs) {
      if (h.locked || (part.archived && ['open', 'claimed'].includes(h.status))) continue;
      const text = [h.summary, h.body, h.result?.summary, h.result?.body, ...(h.result?.refs || [])].filter(Boolean).join('\n');
      const when = h.result?.completed_at || h.created_at;
      const row = citation(part.index + ':' + h.hid, h.title, text, 'handoff', h.status, when, query, isLocalOnlyHandoff(h));
      if (row) add({ ...row, line: null });
    }
    if (!part.archived) {
      const list = await part.listContexts({ limit: 100000 });
      proto(!list.truncated, 'incomplete memory list');
      for (const n of list.contexts)
        if (!n.locked && !/^(chat|routines|records)\//.test(n.slot))
          add(citation(n.slot, n.title, n.body, kindOf(n), status(n), n.updated_at, query, isLocalOnlyContext(n)));
    }
    if (!history) break;
    for (const h of await part.listHeaders()) {
      if (h.locked || !h.archived || !h.tags.includes('handoff-source') || !h.slot.endsWith('/' + h.sha256) || seen.has(h.sha256))
        continue;
      if (sharedOnly && isLocalOnlyContext(h)) continue;
      seen.add(h.sha256);
      const text = query ? (await part.getContext(h.slot))?.body || '' : h.summary;
      add(citation(h.sha256, h.title, text, 'original', 'archived', h.updated_at, query, isLocalOnlyContext(h)));
    }
  }
  found.sort((a, b) => b.date.localeCompare(a.date) || a.source.localeCompare(b.source));
  return { matches: found.length, results: found.slice(0, limit) };
}
const SHARE_PREFIX = /^(memory|projects|patterns|decisions|knowledge|findings|questions|quests|todos|reflections|context)\//;
export async function shareNote(client, { slot, body, confirm, expandOnce }, onReceipt = null) {
  const okParts =
    slot.length <= 128 && !/\.\.|\/\/|\/$/.test(slot) && slot.split('/').every(p => p && !p.startsWith('.') && !p.endsWith('.'));
  proto(SHARE_PREFIX.test(slot) && /^[a-z]+\/[a-z0-9][a-z0-9._/-]*$/.test(slot) && okParts, 'choose a regular shared note name');
  const text = markdownText(body);
  const prior = await client.getContext(slot);
  const canReplace = !prior?.locked && !prior?.archived && !isLocalOnlyContext(prior) && !slot.startsWith('todos/');
  ensure(canReplace, 'this file cannot replace private, locked, or archived material');
  if (prior?.body === text) return { slot, existing: true, writes: 0 };
  const [hash, revision, circle] = [sha256Hex(text), before(prior), client.circleId];
  const code = sha256Hex(JSON.stringify([circle, slot, revision, prior?.sha256, hash])).slice(0, 16);
  if (!confirm) return { slot, confirm: code, sha256: hash, revision, previous: prior?.body || '', content: text, circle };
  ensure(confirm === code, 'the local note or circle changed. review both versions again.');
  const expansion = await prepareSpace(client, estimatedRecordBytes(text), { expandOnce });
  const checked = expansion ? await client.getContext(slot) : prior;
  const unchanged = checked?.sha256 === prior?.sha256 && !checked?.locked && !checked?.archived && !isLocalOnlyContext(checked);
  ensure(unchanged, 'the note changed during expansion');
  const title =
    checked?.title ||
    line(text.split('\n')[0])
      .replace(/^#+\s*/, '')
      .slice(0, 128) ||
    slot;
  const meta = { expectedRev: before(checked), tags: checked?.tags || ['shared'], pin: Boolean(checked?.pinned) };
  const saved = await client.putContext({ slot, title, body: text, ...meta, onReceipt });
  proto((await client.getContext(slot))?.sha256 === hash, 'check the latest note before resubmitting');
  return { slot, revision: saved.rev, sha256: hash, tx_hash: saved.tx_hash, expansion };
}
