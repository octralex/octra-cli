import { isLocalOnlyContext, isLocalOnlyHandoff } from './client.mjs';
import { sha256Hex } from './crypto.mjs';
import { checkoutPath } from './git-checkout.mjs';
import { formatHandoffMarkdown, parseHandoffMarkdown } from './handoff-markdown.mjs';
import { readHandoffMarkdown } from './records.mjs';
import { clean } from './terminal.mjs';

const slug = s => clean(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 44).replace(/^-|-$/g, '') || 'work';
const tableText = s => clean(s).replaceAll('|', '\\|');

export async function checkoutFiles(client) {
  const files = [], rows = [], names = new Set(), originals = new Set();
  let size = 0;
  function add(name, body) {
    if (!checkoutPath(name) || names.has(name)) throw new Error('two records map to one Markdown path. Export separately.');
    names.add(name);
    size += Buffer.byteLength(body);
    if (size > 32 * 1024 * 1024) throw new Error('more than 32 MiB of Markdown. Export smaller sets of records.');
    files.push({ name, body });
  }
  const memory = await client.listContexts({ limit: 100000, strict: true });
  if (memory.truncated) throw new Error('incomplete note listing. Try a smaller workspace.');
  for (const note of memory.contexts) {
    if (isLocalOnlyContext(note) || !note.body.trim() || !/^(agents\.md$|(?:memory|projects|questions|decisions|findings|patterns|knowledge|quests|todos|reflections|context)\/)/.test(note.slot)) continue;
    const name = note.slot + (note.slot.endsWith('.md') ? '' : '.md');
    if (!checkoutPath(name)) throw new Error('unsupported note filename. Export individual notes instead.');
    add(name, note.body);
  }
  for await (const part of client.workspaceHistory()) {
    const headers = await part.listHeaders();
    for (const h of headers) {
      if (!h.archived || originals.has(h.sha256) || !h.tags.includes('record-archive') || isLocalOnlyContext(h) ||
        !h.slot.startsWith('records/handoffs/') || !h.slot.endsWith('/' + h.sha256)) continue;
      const data = await part.getContext(h.slot);
      if (data.sha256 !== h.sha256 || isLocalOnlyContext(data)) throw new Error('record changed during checkout');
      originals.add(h.sha256);
      const original = parseHandoffMarkdown(data.body);
      const date = /^\d{4}-\d\d-\d\d$/.test(original.date) ? original.date : h.updated_at.slice(0, 10);
      const relative = date.slice(0, 7) + '/' + date.slice(8) + '-' + slug(original.from || h.agent) + '-' + slug(h.title) + '-' + h.sha256.slice(0, 12) + '.md';
      add('handoffs/' + relative, data.body);
      rows.push('| ' + date + ' | ' + tableText(original.from || h.agent) + ' | ' + tableText(original.recipients.join(', ')) + ' | archived | [' + tableText(h.title).replace(/[[\]]/g, '') + '](' + relative + ') |');
    }
    const jobs = await part.listHandoffs({ status: 'all', limit: 100000 });
    if (jobs.truncated) throw new Error('incomplete job listing. Export individual jobs instead.');
    for (const h of jobs.handoffs) {
      if (isLocalOnlyHandoff(h) || (part.archived && ['open','claimed'].includes(h.status))) continue;
      const job = await part.getHandoff(h.hid);
      if (!job || isLocalOnlyHandoff(job)) continue;
      const imported = job.refs.some(r => /^markdown:sha256:[0-9a-f]{64}$/.test(r));
      const body = imported ? await readHandoffMarkdown(client, part.index + ':' + job.hid, { original: true }) : formatHandoffMarkdown(job);
      if (imported) originals.add(sha256Hex(body));
      const date = /^\d{4}-\d\d-\d\d/.test(job.created_at) ? job.created_at.slice(0,10) : '1970-01-01';
      const key = sha256Hex(JSON.stringify([job.author, job.created_at, job.from_agent, job.title, job.refs])).slice(0, 12);
      const relative = date.slice(0,7) + '/' + date.slice(8) + '-' + slug(job.from_agent) + '-to-' + slug(job.to_agent) + '-' + slug(job.title) + '-' + key + '.md';
      add('handoffs/' + relative, body);
      rows.push('| ' + date + ' | ' + tableText(job.from_agent) + ' | ' + tableText(job.to_agent) + ' | ' +
        job.status + ' | [' + tableText(job.title).replace(/[[\]]/g,'') + '](' + relative + ') |');
    }
  }
  if (rows.length) add('handoffs/index.md', ['# Handoffs', '', '| Date | From | To | Status | Topic |', '|---|---|---|---|---|', ...rows, ''].join('\n'));
  return files;
}
