import { isLocalOnlyContext, isLocalOnlyHandoff } from './client.mjs';
import { agentName, handoffStatus } from './workspace.mjs';

const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 };

export function extractDoneWhen(handoff) {
  if (!handoff || typeof handoff !== 'object') return '';
  const sources = [
    String(handoff.summary || ''),
    String(handoff.body || ''),
    ...(Array.isArray(handoff.next_steps) ? handoff.next_steps.map(String) : [])
  ];
  for (const src of sources) {
    for (const raw of src.split('\n')) {
      const line = raw.trim().replace(/^[-*]\s*/, '');
      const m = line.match(/^done\s+when\s*:\s*(.+)$/i);
      if (m && m[1].trim()) return m[1].trim();
    }
  }
  return '';
}

export function parseLatestDecision(memoryList = []) {
  const doc = (Array.isArray(memoryList) ? memoryList : [])
    .find(n => n && !n.locked && n.slot === 'memory/decisions');
  if (!doc || !doc.body) return null;
  const lines = String(doc.body)
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#') && !/^[-=]{3,}$/.test(l));
  const bullets = lines.filter(l => /^[-*]\s+/.test(l));
  const rawLatest = (bullets.length ? bullets[bullets.length - 1] : lines[lines.length - 1]) || '';
  const text = rawLatest.replace(/^[-*]\s+/, '').trim();
  if (!text) return null;
  return {
    slot: doc.slot,
    cid: doc.cid,
    rev: Number(doc.rev || 1),
    title: doc.title || 'decision log',
    text,
    entryCount: bullets.length || lines.length,
    updated_at: doc.updated_at || null
  };
}

export function parseWorkspaceCharter(memoryList = []) {
  const list = (Array.isArray(memoryList) ? memoryList : []).filter(n => n && !n.locked);
  const doc = list.find(n => n.slot === 'memory/charter')
    || list.find(n => n.slot === 'agents.md')
    || list.find(n => n.pinned);
  if (!doc) return null;
  const firstLine = String(doc.summary || '')
    || String(doc.body || '').split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'))
    || '';
  return {
    slot: doc.slot,
    cid: doc.cid,
    rev: Number(doc.rev || 1),
    title: doc.title || doc.slot,
    summary: firstLine.replace(/^[-*]\s+/, '').slice(0, 140),
    pinned: Boolean(doc.pinned),
    localOnly: isLocalOnlyContext(doc)
  };
}

export function jobLifecycleLabel(handoff, review = null) {
  const st = handoffStatus(handoff);
  if (st === 'done') {
    return review?.status === 'reviewed' ? 'reviewed by you' : 'agent reported done';
  }
  if (st === 'claimed') return 'claimed';
  if (st === 'claim expired') return 'claim expired';
  if (st === 'cancelled') return 'cancelled';
  return 'open';
}

export function latestJobEvidence(handoff, fullDetail = null) {
  const full = fullDetail || handoff;
  if (!full || full.locked) return '';
  if (full.result && !full.result.locked && full.result.summary) {
    return full.result.summary;
  }
  const timeline = Array.isArray(full.timeline) ? full.timeline.filter(n => n && !n.locked && n.body) : [];
  if (timeline.length) {
    const last = timeline[timeline.length - 1];
    const who = last.agent ? `${last.agent}: ` : '';
    return who + String(last.body).split('\n')[0].trim();
  }
  const noteCount = Number(full.notes || handoff?.notes || 0);
  if (noteCount > 0) return `${noteCount} checkpoint${noteCount === 1 ? '' : 's'} recorded in circle`;
  return '';
}

export function summarizeResumeWork({
  memory = [],
  handoffs = [],
  details = new Map(),
  approvals = [],
  handoffReviews = {},
  customAgents = []
} = {}) {
  const charter = parseWorkspaceCharter(memory);
  const lastDecision = parseLatestDecision(memory);
  const unlocked = (Array.isArray(handoffs) ? handoffs : []).filter(h => h && !h.locked);
  const reviews = handoffReviews && typeof handoffReviews === 'object' ? handoffReviews : {};

  const jobs = unlocked
    .filter(h => h.status === 'open' || h.status === 'claimed' || (h.status === 'done' && !reviews[String(h.hid)]))
    .map(h => {
      const full = details instanceof Map ? (details.get(h.hid) || h) : (details?.[h.hid] || h);
      const review = reviews[String(h.hid)] || null;
      const st = handoffStatus(h);
      const doneWhen = extractDoneWhen(full);
      const evidence = latestJobEvidence(h, full);
      const timelineCount = Array.isArray(full.timeline) ? full.timeline.length : Number(h.notes || 0);
      const claim = full.timeline?.slice().reverse().find(n => n?.kind === 'claim' && !n.locked);
      const claimer = h.status === 'claimed' ? (claim?.agent || h.claimer || '') : '';
      return {
        hid: h.hid,
        title: h.title || `handoff #${h.hid}`,
        status: st,
        lifecycle: jobLifecycleLabel(h, review),
        priority: h.priority || 'normal',
        fromAgent: h.from_agent || 'owner',
        toAgent: h.to_agent || 'any',
        toLabel: agentName(h.to_agent || 'any', customAgents),
        claimer,
        claimerLabel: claimer ? (claimer.startsWith('oct') ? claimer : agentName(claimer, customAgents)) : (h.status === 'claimed' ? 'agent unrecorded' : ''),
        doneWhen,
        evidence,
        notesCount: timelineCount,
        reviewed: review?.status === 'reviewed',
        reviewNote: review?.note || '',
        ctxSlots: Array.isArray(full.ctx_slots) ? full.ctx_slots : (Array.isArray(h.ctx_slots) ? h.ctx_slots : []),
        localOnly: isLocalOnlyHandoff(full) || isLocalOnlyHandoff(h),
        raw: h
      };
    })
    .sort((a, b) => {
      const stageOrder = s => s === 'claimed' ? 0 : (s === 'open' || s === 'claim expired') ? 1 : 2;
      const diff = stageOrder(a.status) - stageOrder(b.status);
      if (diff !== 0) return diff;
      const pDiff = (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2);
      if (pDiff !== 0) return pDiff;
      return b.hid - a.hid;
    });

  const pendingApprovals = (Array.isArray(approvals) ? approvals : []).filter(p => p && p.status === 'pending');

  return {
    charter,
    lastDecision,
    primaryJob: jobs[0] || null,
    jobs,
    pendingApprovals,
    hasWork: Boolean(lastDecision || jobs.length || pendingApprovals.length)
  };
}

export function resumeSummaryFields(summary) {
  const rows = [];
  if (summary.charter) {
    rows.push(['identity', `${summary.charter.title} (${summary.charter.slot} r${summary.charter.rev})`]);
  }
  if (summary.lastDecision) {
    rows.push(['last decision', `${summary.lastDecision.text} (r${summary.lastDecision.rev})`]);
  } else {
    rows.push(['last decision', 'none logged yet (memory/decisions)']);
  }
  if (summary.primaryJob) {
    const j = summary.primaryJob;
    rows.push(['active job', `#${j.hid} ${j.title}`]);
    rows.push(['stage', `${j.lifecycle} (${j.toLabel})`]);
    if (j.claimerLabel) rows.push(['claimed by', j.claimerLabel]);
    if (j.doneWhen) rows.push(['done when', j.doneWhen]);
    rows.push(['evidence', j.evidence || 'no checkpoints or completion evidence yet']);
    if (j.ctxSlots.length) rows.push(['linked notes', j.ctxSlots.join(', ')]);
    if (summary.jobs.length > 1) rows.push(['other jobs', `${summary.jobs.length - 1} more in the handoffs tab`]);
  } else {
    rows.push(['active job', 'no open or unreviewed jobs']);
  }
  if (summary.pendingApprovals.length) {
    rows.push(['approvals', `${summary.pendingApprovals.length} pending in the approvals tab`]);
  }
  return rows;
}
