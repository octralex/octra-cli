import { estimatedRecordBytes, prepareSpace } from './circle-storage.mjs';
import { isLocalOnlyContext, isLocalOnlyHandoff, LOCAL_ONLY_TAG } from './client.mjs';
import { sha256Hex } from './crypto.mjs';
import { markdownText } from './handoff-markdown.mjs';
import { clean } from './terminal.mjs';

const kinds = {
  decision: ['memory', 'recorded'], finding: ['findings', 'recorded'], pattern: ['patterns', 'recorded'],
  question: ['questions', 'pending'], quest: ['quests', 'active'], todo: ['todos', 'open']
};
const updates = {
  question: { answer: ['Answer', 'answered'] },
  quest: { note: ['Contribution', 'active'], done: ['Resolution', 'completed'] },
  todo: { done: ['Result', 'done'], cancel: ['Cancelled', 'cancelled'] }
};
const line = s => clean(s).replace(/\s+/gu, ' ').trim();
const safe = s => line(s).replace(/[^\p{L}\p{N}]+/gu, '-').toLowerCase().replace(/^-|-$/g, '').slice(0, 42) || 'note';
const yaml = s => JSON.stringify(line(s));
const before = note => note?.rev || 0;
const status = note => note?.body?.match(/^status:\s*([a-z-]+)$/m)?.[1] || '';
const kindOf = note => (note?.tags || []).find(k => Object.hasOwn(kinds,k)) || 'note';

export async function planEntry(client, fields) {
  const author = line(client.handle || 'owner');
  const date = new Date().toISOString().slice(0, 10);
  const op = fields.op || 'add';
  const content = markdownText(fields.text || '').trim();
  let slot, title, body, tags, prior, kind;
  if (op === 'add') {
    kind = fields.kind;
    if (!Object.hasOwn(kinds, kind)) throw new Error('choose decision, finding, pattern, question, quest or todo');
    const [folder, initial] = kinds[kind];
    const to = line(fields.to || '').replace(/^@/, '');
    if (kind === 'question' && !/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u.test(to)) throw new Error('choose a recipient with --to');
    title = line(fields.title || Array.from(content.split('\n')[0]).slice(0, 86).join(''));
    if (!title || title.length > 200) throw new Error('use a short title');
    const localOnly = kind === 'todo' || Boolean(fields.private);
    const key = sha256Hex(JSON.stringify([kind,author,title,to,content,localOnly])).slice(0,12);
    slot = kind === 'decision' ? 'memory/decisions' : folder + '/' + date + '-' + safe(title) + '-' + key;
    prior = await client.getContext(slot);
    if (prior?.archived) throw new Error('record was archived. choose a new title.');
    tags = [kind, ...(localOnly ? [LOCAL_ONLY_TAG] : [])];
    if (kind === 'decision') {
      if (localOnly) throw new Error('use a private note for a personal decision');
      title = prior?.title || 'decision log';
      tags = prior?.tags || ['memory','decisions'];
      const entry = '- ' + date + ': ' + line(content);
      if (prior?.body?.split('\n').includes(entry)) return { slot, existing: true, writes: 0 };
      body = (prior?.body?.trimEnd() || '# decision log\n') + '\n' + entry + '\n';
    } else {
      if (prior) return { slot, existing: true, writes: 0 };
      body = ['---', 'kind: ' + kind, 'title: ' + yaml(title), 'from: ' + yaml(author),
        ...(kind === 'question' ? ['to: ' + yaml(to)] : []), 'date: ' + date, 'status: ' + initial,
        ...(localOnly ? ['private: true'] : []), '---', '', '# ' + (kind === 'question' ? 'Question: ' : '') + title,
        ...(kind === 'question' || kind === 'quest' ? ['', '## Question'] : []), '', content, ''].join('\n');
    }
  } else {
    slot = fields.slot;
    if (!/^(questions|quests|todos)\/[^/]+$/.test(slot || '')) throw new Error('choose a question, quest or todo slot');
    prior = await client.getContext(slot);
    kind = kindOf(prior);
    if (!prior || prior.archived || !updates[kind] || !Object.hasOwn(updates[kind], op)) throw new Error('this record cannot take that action');
    if (status(prior) !== kinds[kind][1]) throw new Error('this record is already closed');
    const [section, next] = updates[kind][op];
    title = prior.title;
    tags = prior.tags;
    const entry = '## ' + section + '\n\n**From**: ' + author + '\n**Date**: ' + date + '\n\n' + content + '\n';
    if (prior.body.endsWith(entry)) return { slot, existing: true, writes: 0 };
    body = prior.body.replace(/^status: [a-z-]+$/m, 'status: ' + next).trimEnd() + '\n\n' + entry;
  }
  const write = { slot, body: markdownText(body), title, agent: author, tags, expectedRev: before(prior), pin: Boolean(prior?.pinned) };
  const confirm = sha256Hex(JSON.stringify([client.circleId,write])).slice(0,16);
  return { slot, kind, op, title, revision: before(prior), visibility: isLocalOnlyContext(write) ? 'local tools and circle members' : 'shared with agents', text: content, confirm, write };
}

export async function saveEntry(client, fields, onReceipt = null) {
  const { write, ...plan } = await planEntry(client, fields);
  if (plan.existing || !fields.confirm) return plan;
  if (fields.confirm !== plan.confirm) throw new Error('record changed. review the new revision.');
  const expansion = await prepareSpace(client, estimatedRecordBytes(write.body), fields);
  if (expansion) {
    const moved = await planEntry(client, fields);
    if (moved.existing || moved.write.body !== write.body || moved.write.title !== write.title ||
        JSON.stringify(moved.write.tags) !== JSON.stringify(write.tags)) throw new Error('record changed during expansion. review the new revision.');
    write.expectedRev = moved.revision;
  }
  const saved = await client.putContext({ ...write, onReceipt });
  const read = await client.getContext(plan.slot);
  if (read?.sha256 !== sha256Hex(write.body)) throw new Error('reopen the record to check the latest writer');
  return { slot: plan.slot, title: plan.title, revision: saved.rev, tx_hash: saved.tx_hash, writes: saved.blob_ids.length + 1, expansion };
}

function citation(source, title, text, kind, state, date, query, localOnly) {
  const terms = [...new Set(line(query).toLowerCase().split(' ').filter(Boolean))];
  const lines = String(text || '').split(/\r?\n/);
  const hay = [source,title,kind,state,...lines].join('\n').toLowerCase();
  if (!terms.every(term => hay.includes(term))) return null;
  let at = -1, best = 0;
  const phrase = terms.join(' ');
  if (terms.length) {
    for (const [i,s] of lines.entries()) {
      const lower = s.toLowerCase();
      const score = lower.includes(phrase) ? terms.length + 1 : terms.filter(t => lower.includes(t)).length;
      if (score > 0 && score >= best) { at = i; best = score; }
    }
  }
  if (at < 0) at = lines.findIndex(s => s.trim() && !/^(---|#|[a-z_]+: )/.test(s));
  return { source, title, kind, status: state, date: date || '', local_only: localOnly,
    line: at < 0 ? null : at + 1, excerpt: at < 0 ? '' : Array.from(line(lines[at])).slice(0, 200).join('') };
}

export async function searchRecords(client, { query = '', history = false, limit = 30, pending = false, sharedOnly = false } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be 1 to 500');
  const found = [], seen = new Set();
  const add = row => {
    if (!row || (sharedOnly && row.local_only) || (pending && !['active','pending','open','claimed'].includes(row.status))) return;
    found.push(row);
  };
  for await (const part of client.workspaceHistory()) {
    const jobs = await part.listHandoffs({ status: 'all', limit: 100000 });
    if (jobs.truncated) throw new Error('incomplete handoff list');
    for (const h of jobs.handoffs) {
      if (part.archived && ['open','claimed'].includes(h.status)) continue;
      const source = part.index + ':' + h.hid;
      const excerpt = [h.summary,h.body,h.result?.summary,h.result?.body,...(h.result?.refs || [])].filter(Boolean).join('\n');
      const row = citation(source, h.title, excerpt, 'handoff', h.status, h.result?.completed_at || h.created_at, query, isLocalOnlyHandoff(h));
      if (row) { row.line = null; add(row); }
    }
    if (!part.archived) {
      const list = await part.listContexts({ limit: 100000 });
      if (list.truncated) throw new Error('incomplete memory list');
      for (const n of list.contexts) {
        if (/^(chat|routines|records)\//.test(n.slot)) continue;
        add(citation(n.slot, n.title, n.body, kindOf(n), status(n), n.updated_at, query, isLocalOnlyContext(n)));
      }
    }
    if (!history) break;
    for (const h of await part.listHeaders()) {
      if (!h.archived || !h.tags.includes('handoff-source') || !h.slot.endsWith('/' + h.sha256) || seen.has(h.sha256)) continue;
      if (sharedOnly && isLocalOnlyContext(h)) continue;
      seen.add(h.sha256);
      const text = query ? (await part.getContext(h.slot)).body : h.summary;
      add(citation(h.sha256, h.title, text, 'original', 'archived', h.updated_at, query, isLocalOnlyContext(h)));
    }
  }
  found.sort((a,b) => b.date.localeCompare(a.date) || a.source.localeCompare(b.source));
  return { matches: found.length, results: found.slice(0, limit) };
}

export async function shareNote(client, params, onReceipt = null) {
  const { slot, body, confirm, expandOnce } = params;
  if (!/^(memory|projects|patterns|decisions|knowledge|findings|questions|quests|todos|reflections|context)\/[a-z0-9][a-z0-9._/-]*$/.test(slot) ||
      slot.length > 128 || slot.includes('..') || slot.endsWith('/') || slot.includes('//')) throw new Error('choose a regular shared note name');
  const text = markdownText(body);
  const prior = await client.getContext(slot);
  if (prior?.archived || isLocalOnlyContext(prior) || slot.startsWith('todos/')) throw new Error('this file cannot replace private or archived material');
  if (prior?.body === text) return { slot, existing: true, writes: 0 };
  const hash = sha256Hex(text);
  const code = sha256Hex(JSON.stringify([client.circleId,slot,before(prior),prior?.sha256,hash])).slice(0,16);
  if (!confirm) return { slot, confirm: code, sha256: hash, revision: before(prior), previous: prior?.body || '', content: text, circle: client.circleId };
  if (confirm !== code) throw new Error('the local note or circle changed. review both versions again.');
  const expansion = await prepareSpace(client, estimatedRecordBytes(text), {expandOnce});
  const checked = expansion ? await client.getContext(slot) : prior;
  if (checked?.sha256 !== prior?.sha256 || checked?.archived || isLocalOnlyContext(checked)) throw new Error('the note changed during expansion');
  const saved = await client.putContext({
    slot, title: checked?.title || line(text.split('\n')[0]).replace(/^#+\s*/, '').slice(0, 128) || slot,
    body: text, expectedRev: before(checked), tags: checked?.tags || ['shared'], pin: Boolean(checked?.pinned), onReceipt
  });
  if ((await client.getContext(slot))?.sha256 !== hash) throw new Error('check the latest note before resubmitting');
  return { slot, revision: saved.rev, sha256: hash, tx_hash: saved.tx_hash, expansion };
}
