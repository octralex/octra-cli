import { estimatedRecordBytes, prepareSpace } from './circle-storage.mjs';
import { canonicalAgent } from './agent-names.mjs';
import { isLocalOnlyContext, isLocalOnlyHandoff, LOCAL_ONLY_TAG, splitUtf8ByByteBudget } from './client.mjs';
import { sha256Hex } from './crypto.mjs';
import { formatHandoffMarkdown, markdownText, parseHandoffMarkdown } from './handoff-markdown.mjs';
import { clean } from './terminal.mjs';

const compact = (s, n) => Array.from(clean(s)).slice(0, n).join('');
const slotFor = digest => 'records/handoffs/' + digest;
const refFor = digest => 'markdown:sha256:' + digest;
const isId = s => /^[1-9]\d{0,9}$/.test(s) && Number(s) <= 4294967295;

export function previewHandoff(input, opts = {}) {
  const source = markdownText(input);
  const info = parseHandoffMarkdown(source, opts);
  const specified = typeof opts.to === 'string' ? opts.to.trim().replace(/^@/, '') : '';
  const only = info.recipients.length === 1 && !info.warnings.length ? info.recipients[0] : '';
  const to = canonicalAgent(specified || only);
  const valid = /^[a-zA-Z0-9][\w.-]{0,63}$/.test(to);
  if (specified && !valid) throw new Error('choose one recipient handle with --to');
  const closed = /^(done|closed|resolved|complete[d]?|cancelled|canceled|archived|reviewed|claimed|superseded)$/i.test(info.status);
  const queue = !opts.archive && valid && Boolean(info.topic) && (specified || (!closed && info.intent !== 'fyi' && to !== 'any'));
  const local = Boolean(info.private || opts.private || to === 'local');
  if (queue && local && to !== 'local') throw new Error('private material can only be queued for @local. Use --archive to retain it without a job.');
  const plan = {
    ...info, action: queue ? 'queue' : 'archive', recipient: queue ? to : '', private: local,
    audience: local ? 'Circle members and local tools only' : 'Circle members and connected agents',
    slot: slotFor(info.sha256), max_writes: 1 + Number(queue) + (info.bytes < 1800 ? 0 : splitUtf8ByByteBudget(source).length)
  };
  return { ...plan, confirm: sha256Hex(JSON.stringify(plan)).slice(0, 16) };
}

export async function locateRecord(client, slot) {
  for await (const part of client.workspaceHistory()) {
    const data = await part.getContext(slot);
    if (data) return { part, data };
  }
  return null;
}

async function findJob(part, hash) {
  for (let page = 1; ; page++) {
    const batch = await part.listHandoffs({ status: 'all', page, limit: 100 });
    const found = batch.handoffs.find(job => job.refs.includes(refFor(hash)) && job.ctx_slots.includes(slotFor(hash)));
    if (found) return found;
    if (!batch.truncated) return null;
    if (!batch.handoffs.length) throw new Error('incomplete Circle handoff listing');
  }
}

function verifyOriginal(data, sha) {
  if (!data || data.slot !== slotFor(sha) || sha256Hex(data.body) !== sha) throw new Error('original Markdown is missing or has changed');
  return data.body;
}

export async function importHandoffMarkdown(client, input, opts = {}, onReceipt = null) {
  const source = markdownText(input);
  const plan = previewHandoff(source, opts);
  if (!opts.confirm) return plan;
  if (opts.confirm !== plan.confirm) throw new Error('Markdown or destination changed. Preview this import again.');
  const prior = await locateRecord(client, plan.slot);
  if (prior) {
    verifyOriginal(prior.data, plan.sha256);
    if (isLocalOnlyContext(prior.data) !== plan.private) throw new Error('the original already has a different sharing policy');
    const job = await findJob(prior.part, plan.sha256);
    if (job && plan.recipient && job.to_agent !== plan.recipient) throw new Error('original already assigned to @' + job.to_agent);
    if (!job && plan.action === 'queue' && !prior.data.tags.includes('record-archive')) {
      throw new Error('source saved without a confirmed job. Check previous receipts before making a new handoff. No repeat submission.');
    }
    if (job || plan.action === 'archive') {
      return { action: 'existing', circle: prior.part.circle, index: prior.part.index, hid: job?.hid, status: job?.status, sha256: plan.sha256, writes: 0 };
    }
  }
  const expansion = await prepareSpace(client, estimatedRecordBytes(source, plan.action === 'queue' ? 16384 : 0), opts);
  const title = compact(plan.topic || 'Imported handoff', 150);
  const fromAgent = compact(plan.from || client.handle || 'owner', 80);
  const stored = await client.putContext({
    slot: plan.slot, body: source, title, summary: 'Original Markdown', agent: fromAgent,
    tags: ['handoff-source', ...(plan.action === 'archive' ? ['record-archive'] : []), ...(plan.private ? [LOCAL_ONLY_TAG] : [])], archive: true,
    expectedRev: prior?.part.circle === client.circleId ? prior.data.rev : 0, onReceipt
  });
  const check = await client.getContext(plan.slot);
  verifyOriginal(check, plan.sha256);
  if (!check.archived || isLocalOnlyContext(check) !== plan.private) throw new Error('could not verify source visibility');
  const result = {
    action: plan.action, circle: client.circleId, slot: plan.slot, sha256: plan.sha256,
    writes: 1 + stored.blob_ids.length, source_tx: stored.tx_hash, expansion
  };
  if (plan.action !== 'queue') return result;
  const criteria = compact(plan.doneWhen, 400);
  const request = compact(plan.ask || plan.topic, 500);
  const args = {
    fromAgent, toAgent: plan.recipient, title, ctxSlot: plan.slot, ctxCid: check.cid, isPrivate: plan.private,
    summary: [compact(plan.claim, 350), criteria && 'Done when: ' + criteria].filter(Boolean).join('\n'),
    body: request, refs: [refFor(plan.sha256)]
  };
  try {
    const saved = await client.createHandoff(args);
    onReceipt?.('handoff');
    const job = await client.getHandoff(saved.hid, false, true);
    if (!job || job.to_agent !== plan.recipient || !job.refs?.includes(args.refs[0]) || isLocalOnlyHandoff(job) !== plan.private) throw new Error('unverified job');
    return { ...result, writes: result.writes + 1, hid: saved.hid, status: job.status, job_tx: saved.tx_hash };
  } catch (err) {
    throw new Error('source saved (' + stored.tx_hash + '). Check the queue and execution receipt before retrying. ' + err.message, { cause: err });
  }
}

export async function readHandoffMarkdown(client, id, { original = false, intent, project } = {}) {
  const key = String(id || '').replace(/^#/, '');
  if (/^[a-f0-9]{64}$/.test(key)) {
    const hit = await locateRecord(client, slotFor(key));
    if (!hit) throw new Error('no Markdown with this digest in the workspace');
    return verifyOriginal(hit.data, key);
  }
  const [number, second, ...extra] = key.split(':');
  if (!isId(number) || (second !== undefined && !isId(second)) || extra.length) throw new Error('expected job ID, circle-number:job-ID or Markdown digest');
  for await (const part of client.workspaceHistory()) {
    if (second && part.index !== Number(number)) continue;
    const job = await part.getHandoff(Number(second || number));
    if (!job) break;
    if (!original) return formatHandoffMarkdown(job, { intent, project });
    const ref = job.refs.find(r => /^markdown:sha256:[a-f0-9]{64}$/.test(r));
    if (!ref) throw new Error('job was created in Octra. Export without --original to generate Markdown.');
    const sha = ref.slice(-64);
    if (!job.ctx_slots.includes(slotFor(sha))) throw new Error('original reference does not match job');
    return verifyOriginal(await part.getContext(slotFor(sha)), sha);
  }
  throw new Error('handoff not found in the selected Circle');
}
