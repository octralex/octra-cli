import { isLocalOnlyContext, isLocalOnlyHandoff } from './agent-names.js';
import { agentName, handoffStatus } from './workspace.js';
const list = arr => (Array.isArray(arr) ? arr : []);
const unlocked = arr => list(arr).filter(r => r && !r.locked);
export function extractDoneWhen(h) {
  for (const value of [h?.summary, h?.body, ...list(h?.next_steps)])
    for (const row of String(value || '').split(/\r?\n/)) {
      const hit = row
        .trimStart()
        .replace(/^[-*][ \t]*/, '')
        .match(/^done[ \t]+when[ \t]*:[ \t]*(\S.*)$/i);
      if (hit) return hit[1].trim();
    }
  return '';
}
const meta = d => ({ slot: d.slot, cid: d.cid, rev: Number(d.rev || 1), title: d.title || d.slot });
const lines = d =>
  String(d.body || '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));
export function parseLatestDecision(memory) {
  const d = unlocked(memory).find(n => n.slot === 'memory/decisions');
  if (!d?.body) return null;
  const rows = lines(d).filter(l => !/^[-=]{3,}$/.test(l)),
    bullets = rows.filter(l => /^[-*]\s+/.test(l));
  const text = (bullets.at(-1) || rows.at(-1) || '').replace(/^[-*]\s+/, '').trim();
  if (!text) return null;
  const entryCount = bullets.length || rows.length;
  return { ...meta(d), title: d.title || 'decision log', text, entryCount, updated_at: d.updated_at || null };
}
export function parseWorkspaceCharter(memory) {
  const rows = unlocked(memory);
  const d = rows.find(n => n.slot === 'memory/charter') || rows.find(n => n.slot === 'agents.md') || rows.find(n => n.pinned);
  if (!d) return null;
  const summary = `${d.summary || lines(d)[0] || ''}`.replace(/^[-*]\s+/, '').slice(0, 140);
  return { ...meta(d), summary, pinned: !!d.pinned, localOnly: isLocalOnlyContext(d) };
}
export function jobLifecycleLabel(handoff, review = null) {
  const st = handoffStatus(handoff);
  if (st === 'done') return review?.status === 'reviewed' ? 'reviewed by you' : 'agent reported done';
  return ['claimed', 'claim expired', 'cancelled'].includes(st) ? st : 'open';
}
export function latestJobEvidence(handoff, fullDetail = null) {
  const full = fullDetail || handoff;
  if (!full || full.locked) return '';
  if (full.result && !full.result.locked && full.result.summary) return full.result.summary;
  const last = list(full.timeline).findLast(n => n && !n.locked && n.body);
  if (last) return (last.agent ? last.agent + ': ' : '') + String(last.body).split('\n')[0].trim();
  const n = Number(full.notes || handoff?.notes || 0);
  return n > 0 ? `${n} checkpoint${n === 1 ? '' : 's'} recorded in circle` : '';
}
export function summarizeResumeWork({ memory, handoffs, details, approvals, handoffReviews, customAgents = [] } = {}) {
  const [charter, lastDecision] = [parseWorkspaceCharter(memory), parseLatestDecision(memory)];
  const jobs = [];
  for (const h of unlocked(handoffs)) {
    const { hid, priority = 'normal', from_agent: fromAgent = 'owner', to_agent: toAgent = 'any' } = h;
    const review = handoffReviews?.[hid];
    if (!['claimed', 'open'].includes(h.status) && (h.status !== 'done' || review?.status === 'reviewed')) continue;
    const full = (details instanceof Map ? details.get(hid) : details?.[hid]) || h;
    const timeline = list(full.timeline),
      claim = timeline.findLast(n => n?.kind === 'claim' && !n.locked);
    const claimer = h.status === 'claimed' ? claim?.agent || h.claimer || '' : '';
    const label = id => agentName(id, customAgents);
    const unclaimed = h.status === 'claimed' ? 'agent unrecorded' : '';
    const claimerLabel = claimer ? (claimer.startsWith('oct') ? claimer : label(claimer)) : unclaimed;
    const route = { fromAgent, toAgent, toLabel: label(toAgent), claimer, claimerLabel };
    const title = h.title || 'handoff #' + hid;
    const job = { hid, title, status: handoffStatus(h), lifecycle: jobLifecycleLabel(h, review), priority };
    const [evidence, doneWhen] = [latestJobEvidence(h, full), extractDoneWhen(full)];
    const notesCount = Array.isArray(full.timeline) ? timeline.length : Number(h.notes || 0);
    const ctxSlots = Array.isArray(full.ctx_slots) ? full.ctx_slots : list(h.ctx_slots);
    const localOnly = isLocalOnlyHandoff(full) || isLocalOnlyHandoff(h);
    const result = { doneWhen, evidence, notesCount, reviewed: review?.status === 'reviewed', reviewNote: review?.note || '' };
    jobs.push({ ...job, ...route, ...result, ctxSlots, localOnly, raw: h });
  }
  const stage = h => (h.status === 'claimed' ? 0 : ['open', 'claim expired'].includes(h.status) ? 1 : 2);
  const rank = h => ({ urgent: 0, high: 1, low: 3 })[h.priority] ?? 2;
  jobs.sort((a, b) => stage(a) - stage(b) || rank(a) - rank(b) || b.hid - a.hid);
  const pendingApprovals = list(approvals).filter(p => p?.status === 'pending');
  const hasWork = Boolean(lastDecision || jobs.length || pendingApprovals.length);
  return { charter, lastDecision, primaryJob: jobs[0] || null, jobs, pendingApprovals, hasWork };
}
export function resumeSummaryFields(summary) {
  const rows = [];
  if (summary.charter) rows.push(['identity', `${summary.charter.title} (${summary.charter.slot} r${summary.charter.rev})`]);
  const dec = summary.lastDecision
    ? `${summary.lastDecision.text} (r${summary.lastDecision.rev})`
    : 'none logged yet (memory/decisions)';
  rows.push(['last decision', dec]);
  if (summary.primaryJob) {
    const j = summary.primaryJob;
    rows.push(['active job', `#${j.hid} ${j.title}`], ['stage', `${j.lifecycle} (${j.toLabel})`]);
    if (j.claimerLabel) rows.push(['claimed by', j.claimerLabel]);
    if (j.doneWhen) rows.push(['done when', j.doneWhen]);
    rows.push(['evidence', j.evidence || 'no checkpoints or completion evidence yet']);
    if (j.ctxSlots.length) rows.push(['linked notes', j.ctxSlots.join(', ')]);
    if (summary.jobs.length > 1) rows.push(['other jobs', `${summary.jobs.length - 1} more in the handoffs tab`]);
  } else rows.push(['active job', 'no open or unreviewed jobs']);
  if (summary.pendingApprovals.length)
    rows.push(['approvals', `${summary.pendingApprovals.length} pending in the approvals tab`]);
  return rows;
}
