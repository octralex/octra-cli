import { isLocalOnlyContext, isLocalOnlyHandoff } from './agent-names.js';
import { sha256Hex } from './crypto-kdf.js';
import { checkoutPath } from './git-checkout.js';
import { formatHandoffMarkdown, markdownText, parseHandoffMarkdown } from './handoff-markdown.js';
import { saveEntry, searchRecords, shareNote } from './work-journal.js';
import { gitHead, gitSegment, saveGitSegment } from './git-store.js';
import { circleCapacity } from './circle-storage.js';
import { formatOctRaw } from './networks.js';
import { importHandoffMarkdown, readHandoffMarkdown } from './records.js';
import { clean } from './terminal.js';
import { assertCircleOnlyOp } from './daemon-local.js';
import { ProtocolError, ValidationError } from './errors.js';
const NOTE_FOLDERS = new Set(
  'memory projects questions decisions findings patterns knowledge quests todos reflections context'.split(' ')
);
const slug = s =>
  clean(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 44)
    .replace(/^-|-$/g, '') || 'work';
const tableText = s => clean(s).replaceAll('|', '\\|');
export async function checkoutFiles(client) {
  const [files, rows, names, originals] = [[], [], new Set(), new Set()];
  let size = 0;
  function add(name, rawBody) {
    const [body, key] = [markdownText(rawBody), name.normalize('NFC').toLowerCase()];
    if (!checkoutPath(name) || names.has(key))
      throw new ValidationError('two records map to one Markdown path. Export separately.');
    names.add(key);
    size += Buffer.byteLength(body);
    if (size > 32 * 1024 * 1024) throw new ValidationError('more than 32 MiB of Markdown. Export smaller sets of records.');
    files.push({ name, body });
  }
  function append(date, from, to, status, title, key, body, archived = false) {
    const who = slug(from) + (archived ? '' : '-to-' + slug(to));
    const relative = date.slice(0, 7) + '/' + [date.slice(8), who, slug(title), key].join('-') + '.md';
    add('handoffs/' + relative, body);
    const link = '[' + tableText(title).replace(/[[\]]/g, '') + '](' + relative + ')';
    rows.push('| ' + [date, tableText(from), tableText(to), status, link].join(' | ') + ' |');
  }
  const memory = await client.listContexts({ limit: 100000, strict: true });
  if (memory.truncated) throw new ProtocolError('incomplete note listing. Try a smaller workspace.');
  for (const note of memory.contexts) {
    if (note.locked) continue;
    const eligible = note.slot === 'agents.md' || (NOTE_FOLDERS.has(note.slot.split('/')[0]) && note.slot.includes('/'));
    if (!eligible || isLocalOnlyContext(note) || !note.body.trim()) continue;
    const name = note.slot + (note.slot.endsWith('.md') ? '' : '.md');
    if (!checkoutPath(name)) throw new ValidationError('unsupported note filename. Export individual notes instead.');
    add(name, note.body);
  }
  for await (const part of client.workspaceHistory()) {
    for (const h of await part.listHeaders()) {
      if (h.locked || !h.archived || originals.has(h.sha256) || !h.tags.includes('record-archive') || isLocalOnlyContext(h))
        continue;
      if (!h.slot.startsWith('records/handoffs/') || !h.slot.endsWith('/' + h.sha256)) continue;
      const data = await part.getContext(h.slot);
      if (!data || data.locked || data.sha256 !== h.sha256 || isLocalOnlyContext(data))
        throw new ProtocolError('record changed during checkout');
      originals.add(h.sha256);
      const original = parseHandoffMarkdown(data.body);
      const date = /^\d{4}-\d\d-\d\d$/.test(original.date) ? original.date : String(h.updated_at || '1970-01-01').slice(0, 10);
      const who = [original.from || h.agent, original.recipients.join(', '), 'archived', h.title, h.sha256.slice(0, 12)];
      append(date, ...who, data.body, true);
    }
    const jobs = await part.listHandoffs({ status: 'all', limit: 100000 });
    if (jobs.truncated) throw new ProtocolError('incomplete job listing. Export individual jobs instead.');
    for (const h of jobs.handoffs) {
      if (h.locked || isLocalOnlyHandoff(h) || (part.archived && ['open', 'claimed'].includes(h.status))) continue;
      const job = await part.getHandoff(h.hid);
      if (!job || job.locked || isLocalOnlyHandoff(job)) continue;
      const ref = (job.refs || []).find(r => /^markdown:sha256:[0-9a-f]{64}$/.test(r));
      let body;
      if (ref) {
        const sha = ref.slice(-64);
        const slot = 'records/handoffs/' + sha;
        if (!(job.ctx_slots || []).includes(slot)) throw new ProtocolError('original reference does not match job');
        const orig = await part.getContext(slot);
        if (!orig || orig.locked || orig.slot !== slot || sha256Hex(orig.body) !== sha)
          throw new ProtocolError('original markdown is missing or has changed');
        if (isLocalOnlyContext(orig)) continue;
        body = orig.body;
        originals.add(sha);
      } else body = formatHandoffMarkdown(job);
      const date = /^\d{4}-\d\d-\d\d/.test(job.created_at) ? job.created_at.slice(0, 10) : '1970-01-01';
      const key = sha256Hex(JSON.stringify([job.author, job.created_at, job.from_agent, job.title, job.refs])).slice(0, 12);
      append(date, job.from_agent, job.to_agent, job.status, job.title, key, body);
    }
  }
  const idxHead = ['# Handoffs', '', '| Date | From | To | Status | Topic |', '|---|---|---|---|---|'];
  if (rows.length) add('handoffs/index.md', [...idxHead, ...rows, ''].join('\n'));
  return files;
}
export async function workspaceOperation(client, req, onProgress = null) {
  let confirmed = 0;
  const receipt = (stage, part = 1, total = 1) => onProgress?.({ confirmed: ++confirmed, stage, part, total });
  const { action, options, address } = req;
  if (['git-head', 'git-get', 'git-put', 'checkout-files', 'checkout-share', 'git-estimate'].includes(action))
    assertCircleOnlyOp(client, 'git checkout and push');
  if (action === 'git-head') return gitHead(client, address);
  if (action === 'git-get') return gitSegment(client, address, req.hash);
  if (action === 'git-put') return saveGitSegment(client, options, receipt);
  if (action === 'records-write') return saveEntry(client, options, receipt);
  if (action === 'records-find') return searchRecords(client, options);
  if (action === 'handoff-import') return importHandoffMarkdown(client, req.source, options, receipt);
  if (action === 'handoff-export') return readHandoffMarkdown(client, req.id, options);
  if (action === 'checkout-files') {
    if (req.address) await gitHead(client, req.address);
    return checkoutFiles(client);
  }
  if (action === 'checkout-share') {
    await gitHead(client, options.address);
    return shareNote(client, options, receipt);
  }
  if (action === 'git-estimate') {
    const count = req.max_writes;
    if (!Number.isSafeInteger(count) || count < 2 || count > 128) throw new ValidationError('invalid git save size');
    const meta = await client.rpc.cachedMeta(client.circleId, client.signer);
    if (!meta?.initialized || meta.archived || meta.next_circle) throw new ProtocolError('fee estimate unavailable');
    const [entries, bytes] = [Number(meta.kv_entries), Number(meta.kv_bytes)];
    if (!Number.isSafeInteger(entries) || !Number.isSafeInteger(bytes)) throw new ProtocolError('missing circle usage');
    const budget = { kv_entries: entries + 2 * count, kv_bytes: bytes + 45056 * count };
    const rate = await client.rpc.resolveFee('circle_call', 10000, { method: 'put_blob', meta: budget, payloadBytes: 45056 });
    if (!/^\d+$/.test(rate) || BigInt(rate) <= 0n) throw new ProtocolError('fee estimate unavailable');
    return { estimated_oct: formatOctRaw(BigInt(rate) * BigInt(count)) };
  }
  if (action === 'capacity') {
    const state = await circleCapacity(client);
    const history = [];
    const walk = typeof client.walkMetaHistory === 'function' ? client.walkMetaHistory() : client.workspaceHistory();
    for await (const part of walk)
      history.push({ index: part.index, circle: part.circle, bytes: part.bytes, archived: part.archived });
    return { ...state, root: history.at(-1).circle, history };
  }
  throw new ValidationError('unknown workspace operation');
}
