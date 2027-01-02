import fs from 'node:fs';
import { estimatedRecordBytes, prepareSpace } from './circle-storage.js';
import { canonicalAgent, isLocalOnlyContext, isLocalOnlyHandoff, LOCAL_ONLY_TAG, splitUtf8ByByteBudget } from './agent-names.js';
import { sha256Hex } from './crypto-kdf.js';
import { formatHandoffMarkdown, markdownText, parseHandoffMarkdown, RECORD_BYTES } from './handoff-markdown.js';
import { clean } from './terminal.js';
import { errorMessage, IoError, ProtocolError, ValidationError } from './errors.js';
export function sourceFile(file) {
  if (file === '-') {
    const [chunks, buf] = [[], Buffer.alloc(65536)];
    let total = 0;
    for (;;) {
      let n;
      try {
        n = fs.readSync(0, buf, 0, buf.length, null);
      } catch (err) {
        throw new IoError(`failed to read stdin: ${errorMessage(err)}`, { cause: err });
      }
      if (!n) break;
      if ((total += n) > RECORD_BYTES) throw new ValidationError('markdown exceeds the 2 MiB per-record limit');
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return markdownText(Buffer.concat(chunks, total));
  }
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > RECORD_BYTES) throw new ValidationError('choose a regular markdown file up to 2 MiB');
    return markdownText(fs.readFileSync(fd));
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new IoError(`failed to read markdown file ${file}: ${errorMessage(err)}`, { cause: err });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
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
  if (specified && !valid) throw new ValidationError('choose one recipient handle with --to');
  const closed = /^(done|closed|resolved|complete[d]?|cancelled|canceled|archived|reviewed|claimed|superseded)$/i.test(
    info.status
  );
  const queue =
    !opts.archive && valid && Boolean(info.topic) && (specified || (!closed && info.intent !== 'fyi' && to !== 'any'));
  const local = Boolean(info.private || opts.private || to === 'local');
  if (queue && local && to !== 'local')
    throw new ValidationError('private material can only be queued for @local. use --archive to retain it without a job.');
  const isLocalWs = opts.workspaceMode === 'local';
  const audience = local
    ? isLocalWs
      ? 'you and @local only (this device)'
      : 'circle members and local tools only'
    : isLocalWs
      ? 'connected agents on this device'
      : 'circle members and connected agents';
  const [slot, action, recipient] = [slotFor(info.sha256), queue ? 'queue' : 'archive', queue ? to : ''];
  const max_writes = 1 + Number(queue) + (info.bytes < 1800 ? 0 : splitUtf8ByByteBudget(source).length);
  const plan = { ...info, action, recipient, private: local, audience, slot, max_writes };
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
    if (!batch.handoffs.length) throw new ProtocolError('incomplete circle handoff listing');
  }
}
function verifyOriginal(data, sha) {
  if (!data || data.slot !== slotFor(sha) || sha256Hex(data.body) !== sha)
    throw new ProtocolError('original markdown is missing or has changed');
  return data.body;
}
export async function importHandoffMarkdown(client, input, opts = {}, onReceipt = null) {
  const source = markdownText(input);
  const planOpts =
    !opts.confirm && opts.workspaceMode === undefined && client?.workspaceMode === 'local'
      ? { ...opts, workspaceMode: 'local' }
      : opts;
  const plan = previewHandoff(source, planOpts);
  if (!opts.confirm) return plan;
  if (opts.confirm !== plan.confirm) throw new ValidationError('markdown or destination changed. preview this import again.');
  const prior = await locateRecord(client, plan.slot);
  if (prior) {
    verifyOriginal(prior.data, plan.sha256);
    if (isLocalOnlyContext(prior.data) !== plan.private)
      throw new ProtocolError('the original already has a different sharing policy');
    const job = await findJob(prior.part, plan.sha256);
    if (job && plan.recipient && job.to_agent !== plan.recipient)
      throw new ProtocolError('original already assigned to @' + job.to_agent);
    if (!job && plan.action === 'queue' && !prior.data.tags.includes('record-archive'))
      throw new ProtocolError('source saved without a confirmed job. check previous receipts. no repeat submission.');
    const { circle, index } = prior.part,
      { sha256 } = plan;
    if (job || plan.action === 'archive')
      return { action: 'existing', circle, index, hid: job?.hid, status: job?.status, sha256, writes: 0 };
  }
  const expansion = await prepareSpace(client, estimatedRecordBytes(source, plan.action === 'queue' ? 16384 : 0), opts);
  const [title, fromAgent] = [compact(plan.topic || 'imported handoff', 150), compact(plan.from || client.handle || 'owner', 80)];
  const { slot, sha256, action, recipient: toAgent, private: isPrivate } = plan;
  const tags = ['handoff-source', ...(action === 'archive' ? ['record-archive'] : []), ...(isPrivate ? [LOCAL_ONLY_TAG] : [])];
  const expectedRev = prior?.part.circle === (client.circleId || client.workspaceId) ? prior.data.rev : 0;
  const original = { slot, body: source, title, summary: 'original markdown', agent: fromAgent, tags };
  const stored = await client.putContext({ ...original, archive: true, expectedRev, onReceipt });
  const check = await client.getContext(plan.slot);
  verifyOriginal(check, plan.sha256);
  if (!check.archived || isLocalOnlyContext(check) !== plan.private)
    throw new ProtocolError('could not verify source visibility');
  const [writes, source_tx] = [1 + stored.blob_ids.length, stored.tx_hash];
  const result = { action, circle: client.circleId || client.workspaceId, slot, sha256, writes, source_tx, expansion };
  if (plan.action !== 'queue') return result;
  const [criteria, request] = [compact(plan.doneWhen, 400), compact(plan.ask || plan.topic, 500)];
  const summary = [compact(plan.claim, 350), criteria && 'Done when: ' + criteria].filter(Boolean).join('\n');
  const [refs, ctxCid] = [[refFor(sha256)], check.cid];
  const args = { fromAgent, toAgent, title, ctxSlot: slot, ctxCid, isPrivate, summary, body: request, refs };
  try {
    const saved = await client.createHandoff(args);
    onReceipt?.('handoff');
    const job = await client.getHandoff(saved.hid, false, true);
    if (!job || job.to_agent !== plan.recipient || !job.refs?.includes(args.refs[0]) || isLocalOnlyHandoff(job) !== plan.private)
      throw new ProtocolError('unverified job');
    return { ...result, writes: result.writes + 1, hid: saved.hid, status: job.status, job_tx: saved.tx_hash };
  } catch (err) {
    const msg = 'source saved (' + stored.tx_hash + '). check the queue and execution receipt before retrying. ' + err.message;
    throw new ProtocolError(msg, { cause: err });
  }
}
export async function readHandoffMarkdown(client, id, { original = false, intent, project } = {}) {
  const key = String(id || '').replace(/^#/, '');
  if (/^[a-f0-9]{64}$/.test(key)) {
    const hit = await locateRecord(client, slotFor(key));
    if (!hit) throw new ValidationError('no markdown with this digest in the workspace');
    return verifyOriginal(hit.data, key);
  }
  const [number, second, ...extra] = key.split(':');
  if (!isId(number) || (second !== undefined && !isId(second)) || extra.length)
    throw new ValidationError('expected job ID, circle-number:job-ID or markdown digest');
  for await (const part of client.workspaceHistory()) {
    if (second && part.index !== Number(number)) continue;
    const job = await part.getHandoff(Number(second || number));
    if (!job) break;
    if (!original) return formatHandoffMarkdown(job, { intent, project });
    const ref = job.refs.find(r => /^markdown:sha256:[a-f0-9]{64}$/.test(r));
    if (!ref) throw new ValidationError('job was created in octra. export without --original to generate markdown.');
    const sha = ref.slice(-64);
    if (!job.ctx_slots.includes(slotFor(sha))) throw new ProtocolError('original reference does not match job');
    return verifyOriginal(await part.getContext(slotFor(sha)), sha);
  }
  throw new ValidationError('handoff not found in the selected circle');
}
