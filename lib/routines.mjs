import { childEnvironment } from './process-env.mjs';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';

export const ROUTINES_SLOT = 'routines/schedule';
export const ROUTINE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function sanitizeRoutineLabel(value, fallback = '') {
  return String(value || fallback).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export const ROUTINE_TEMPLATES = [
  {
    id: 'handoff-sweeper',
    name: 'handoff sweeper',
    schedule: '*/15 * * * *',
    task: 'check open handoffs assigned to me or any. claim the highest-priority handoff, execute it cleanly, add a concise checkpoint, and mark it done with receipts. if none are open, reply "no open handoffs".'
  },
  {
    id: 'balance-watch',
    name: 'balance & activity check',
    schedule: '0 * * * *',
    task: 'check all wallet balances (public, encrypted, and cross-chain) and recent activity. report any low OCT balance (<0.5 OCT) or pending approvals.'
  },
  {
    id: 'circle-digest',
    name: 'workspace digest',
    schedule: '0 9 * * *',
    task: 'review recent memory updates, open handoffs, and wallet activity. write a concise 5-line status summary to projects/status.'
  }
];

const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

export function validateCronExpr(expr) {
  if (typeof expr !== 'string' || expr.length > 256 || /[^0-9*,\-/ ]/.test(expr)) throw new Error('invalid 5-field cron expression');
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('invalid 5-field cron expression (example: */15 * * * *)');
  for (const [i, part] of parts.entries()) {
    const [min, max] = ranges[i];
    for (const item of part.split(',')) {
      const m = item.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
      if (!m || (m[2] && (Number(m[2]) < min || Number(m[2]) > max)) ||
          (m[3] && (Number(m[3]) < Number(m[2]) || Number(m[3]) > max)) ||
          (m[4] && (Number(m[4]) < 1 || Number(m[4]) > max - min + 1 || (m[2] && !m[3])))) {
        throw new Error('invalid cron field ' + (i + 1) + ' (expected ' + min + ' to ' + max + ')');
      }
    }
  }
  return parts.join(' ');
}

export function parseRoutinesDoc(ctx) {
  if (!ctx || ctx.locked || !ctx.body) return { routines: [], rev: ctx?.rev || 0 };
  try {
    const parsed = JSON.parse(ctx.body);
    const list = Array.isArray(parsed?.routines) ? parsed.routines : (Array.isArray(parsed) ? parsed : []);
    return {
      rev: Number(ctx.rev || 0),
      routines: list.filter(r => {
        if (!r || typeof r.id !== 'string' || !ROUTINE_ID_RE.test(r.id) || typeof r.schedule !== 'string' || !r.task) return false;
        try { validateCronExpr(r.schedule); return true; } catch { return false; }
      }).map(r => ({
        id: r.id,
        name: sanitizeRoutineLabel(r.name, r.id).slice(0, 80) || r.id,
        schedule: validateCronExpr(r.schedule),
        agent: sanitizeRoutineLabel(r.agent, 'codex').replace(/[^a-z0-9_-]/gi, '').slice(0, 48) || 'codex',
        task: String(r.task),
        enabled: r.enabled !== false,
        last_run: r.last_run || null,
        last_status: sanitizeRoutineLabel(r.last_status, '').slice(0, 120)
      }))
    };
  } catch {
    return { routines: [], rev: Number(ctx.rev || 0) };
  }
}

export async function loadRoutines(client) {
  const ctx = await client.getContext(ROUTINES_SLOT);
  if (ctx?.locked) throw new Error('routine schedule is locked. open the correct circle to view it.');
  return parseRoutinesDoc(ctx);
}

export async function saveRoutines(client, routines, expectedRev = 0, agent = 'owner') {
  const body = JSON.stringify({ version: 1, routines }, null, 2);
  const saved = await client.putContext({
    slot: ROUTINES_SLOT,
    title: 'autonomous routines & cron schedule',
    tags: ['routines', 'cron'],
    pin: false,
    body,
    expectedRev,
    agent
  });
  if (!saved?.ok) throw new Error('circle did not confirm the schedule update. refresh before retrying.');
  return saved;
}

export function sameRoutine(a, b) {
  return Boolean(a && b && ['id', 'agent', 'task', 'name', 'schedule'].every(key => a[key] === b[key]));
}

export async function recordRoutineResult(client, job, status, agent) {
  const { routines, rev } = await loadRoutines(client);
  const current = routines.find(r => r.id === job.id);
  if (!sameRoutine(current, job) || (current.last_run || null) !== (job.last_run || null)) {
    throw new Error('the routine changed during this run.');
  }
  current.last_run = new Date().toISOString();
  current.last_status = status;
  await saveRoutines(client, routines, rev, agent);
  return routines;
}

export function createRoutineRecord({ name, schedule, agent, task }) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('routine name required');
  const cron = validateCronExpr(schedule);
  const cleanTask = String(task || '').trim();
  if (!cleanTask) throw new Error('routine task prompt required');
  const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'job';
  const id = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
  return {
    id,
    name: cleanName,
    schedule: cron,
    agent: String(agent || 'codex'),
    task: cleanTask,
    enabled: true,
    last_run: null,
    last_status: ''
  };
}

export function formatCrontabLine(routine, { cliPath = '', nodeBin = process.execPath } = {}) {
  if (typeof routine?.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(routine.id)) throw new Error('invalid routine id');
  const schedule = validateCronExpr(routine.schedule);
  const quote = s => {
    if (!path.isAbsolute(s) || /[\x00-\x1f\x7f%]/.test(s)) throw new Error('invalid cron executable path');
    return "'" + s.replaceAll("'", "'\\''") + "'";
  };
  const bin = cliPath ? quote(nodeBin) + ' ' + quote(path.resolve(cliPath)) : 'octra';
  return `${schedule} ${bin} cron run ${routine.id} >> "$HOME/.octra/cron-${routine.id}.log" 2>&1 # octra-routine:${routine.id}`;
}

export function installLocalCrontab(routines, { cliPath = '', nodeBin = process.execPath } = {}) {
  const current = spawnSync('crontab', ['-l'], { env: childEnvironment(), encoding: 'utf8', timeout: 5000 });
  if (current.error || (current.status !== 0 && !(current.status === 1 && /no crontab for/i.test(current.stderr || '')))) {
    throw new Error('unable to read the current crontab. no schedules were changed.');
  }
  const baseLines = (current.status === 0 ? current.stdout : '')
    .split('\n')
    .filter(line => !line.includes('# octra-routine:'));
  while (baseLines.length && !baseLines.at(-1).trim()) baseLines.pop();
  const active = routines.filter(r => r.enabled);
  const added = active.map(r => formatCrontabLine(r, { cliPath, nodeBin }));
  const next = [...baseLines, ...added, ''].join('\n');
  const res = spawnSync('crontab', ['-'], { env: childEnvironment(), input: next, encoding: 'utf8', timeout: 5000 });
  if (res.status !== 0) {
    throw new Error(`crontab install failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return { installed: added.length, lines: added };
}

export function checkLocalRunnerStatus(routines = []) {
  const probe = spawnSync('crontab', ['-l'], { env: childEnvironment(), encoding: 'utf8', timeout: 3000 });
  if (probe.error) {
    return {
      state: 'unknown',
      label: 'runner status unknown',
      detail: 'could not inspect local crontab on this machine.',
      installedIds: []
    };
  }
  if (probe.status !== 0) {
    if (probe.status === 1 && /no crontab for/i.test(probe.stderr || '')) {
      return {
        state: 'none',
        label: 'no runner connected',
        detail: 'saved schedules do not run until you install local crontab or configure a VPS / cloud runner.',
        installedIds: []
      };
    }
    return {
      state: 'unknown',
      label: 'runner status unknown',
      detail: 'unable to read crontab status.',
      installedIds: []
    };
  }
  const lines = String(probe.stdout || '').split('\n');
  const installedIds = [];
  for (const line of lines) {
    const m = line.match(/#\s*octra-routine:([a-z0-9_-]+)/i);
    if (m) installedIds.push(m[1]);
  }
  const enabled = (Array.isArray(routines) ? routines : []).filter(r => r && r.enabled);
  const matching = enabled.filter(r => installedIds.includes(r.id));
  if (!installedIds.length || (enabled.length && !matching.length)) {
    return {
      state: 'none',
      label: 'no runner connected',
      detail: 'no matching local crontab entry found. saved routines wait for a connected runner.',
      installedIds
    };
  }
  if (matching.length < enabled.length) {
    return {
      state: 'partial',
      label: `local crontab (${matching.length}/${enabled.length} routines)`,
      detail: 'runs only while this device is awake and the agent session is unlocked.',
      installedIds
    };
  }
  return {
    state: 'local',
    label: `local crontab (${matching.length} active)`,
    detail: 'runs only while this device is awake and the agent session is unlocked.',
    installedIds
  };
}

export function buildCloudRoutineGuide(routine, { circleId = '', network = 'devnet' } = {}) {
  const safeName = sanitizeRoutineLabel(routine?.name, routine?.id || 'routine').slice(0, 80);
  const safeAgent = sanitizeRoutineLabel(routine?.agent, 'codex').replace(/[^a-z0-9_-]/gi, '').slice(0, 48) || 'codex';
  const safeSchedule = validateCronExpr(routine?.schedule);
  return [
    `routine: ${safeName} (${safeSchedule}) -> @${safeAgent}`,
    `circle: ${circleId || '(active circle)'} (${network})`,
    '',
    '1. always-on VPS / linux crontab (recommended when laptop sleeps):',
    `   ${formatCrontabLine(routine)}`,
    '   note: unlock the daemon on the VPS with "octra unlock --ttl 86400" or run headless.',
    '',
    '2. cloud routines (claude code routines / codex cloud / antigravity automation):',
    `   schedule : ${safeSchedule}`,
    '   setup    : install octra-cli (npm i -g octra-cli), connect circle with OCTRA_CIRCLE + vault password secret, unlock session.',
    `   prompt   : ${routine.task}`
  ].join('\n');
}
