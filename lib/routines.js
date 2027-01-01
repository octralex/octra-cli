import { childEnvironment } from './process-env.js';
import { spawnSync } from 'node:child_process';
import { IoError, ProtocolError, RpcError, ValidationError } from './errors.js';
import crypto from 'node:crypto';
import path from 'node:path';
export const [ROUTINES_SLOT, ROUTINE_ID_RE] = ['routines/schedule', /^[a-z0-9][a-z0-9_-]{0,63}$/i];
const sanitizeRoutineLabel = (v, fb = '') =>
  String(v || fb)
    .replace(/[\s\x00-\x1f\x7f]+/g, ' ')
    .trim();
const sweep =
  'check open handoffs assigned to me or any. claim the highest-priority handoff, execute it cleanly, add a concise checkpoint, and mark it done with receipts. if none are open, reply "no open handoffs".';
const watch =
  'check all wallet balances (public, encrypted, and cross-chain) and recent activity. report any low OCT balance (<0.5 OCT) or pending approvals.';
const digest =
  'review recent memory updates, open handoffs, and wallet activity. write a concise 5-line status summary to projects/status.';
export const ROUTINE_TEMPLATES = [
  { id: 'handoff-sweeper', name: 'handoff sweeper', schedule: '*/15 * * * *', task: sweep },
  { id: 'balance-watch', name: 'balance & activity check', schedule: '0 * * * *', task: watch },
  { id: 'circle-digest', name: 'workspace digest', schedule: '0 9 * * *', task: digest }
];
const cleanAgent = id =>
  sanitizeRoutineLabel(id)
    .replace(/[^a-z0-9_-]/gi, '')
    .slice(0, 48) || 'codex';
export function validateCronExpr(expr) {
  if (typeof expr !== 'string' || expr.length > 256 || /[^0-9*,\-/ ]/.test(expr))
    throw new ValidationError('invalid 5-field cron expression');
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new ValidationError('invalid 5-field cron expression (example: */15 * * * *)');
  for (const [i, part] of parts.entries()) {
    const [min, max] = [[0, 0, 1, 1, 0][i], [59, 23, 31, 12, 7][i]];
    for (const item of part.split(',')) {
      const m = item.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
      if (
        !m ||
        (m[2] && (Number(m[2]) < min || Number(m[2]) > max)) ||
        (m[3] && (Number(m[3]) < Number(m[2]) || Number(m[3]) > max)) ||
        (m[4] && (Number(m[4]) < 1 || Number(m[4]) > max - min + 1 || (m[2] && !m[3])))
      )
        throw new ValidationError('invalid cron field ' + (i + 1) + ' (expected ' + min + ' to ' + max + ')');
    }
  }
  return parts.join(' ');
}
export function parseRoutinesDoc(ctx) {
  if (!ctx || ctx.locked || !ctx.body) return { routines: [], rev: ctx?.rev || 0 };
  try {
    const parsed = JSON.parse(ctx.body);
    if (!parsed || typeof parsed !== 'object') throw new ValidationError('invalid routines document');
    const [list, routines] = [Array.isArray(parsed?.routines) ? parsed.routines : Array.isArray(parsed) ? parsed : [], []];
    const seen = new Set();
    for (const r of list) {
      if (typeof r?.id !== 'string' || !ROUTINE_ID_RE.test(r.id) || seen.has(r.id)) continue;
      if (typeof r.task !== 'string' || !r.task.trim()) continue;
      let schedule;
      try {
        schedule = validateCronExpr(r.schedule);
      } catch (err) {
        if (err instanceof ValidationError) continue;
        throw err;
      }
      seen.add(r.id);
      const name = sanitizeRoutineLabel(r.name, r.id).slice(0, 80) || r.id;
      const meta = { id: r.id, name, schedule, agent: cleanAgent(r.agent), task: r.task.trim(), enabled: r.enabled !== false };
      routines.push({ ...meta, last_run: r.last_run || null, last_status: sanitizeRoutineLabel(r.last_status).slice(0, 120) });
    }
    return { rev: Number(ctx.rev || 0), routines };
  } catch (err) {
    throw new ValidationError('invalid routines document', { cause: err });
  }
}
export async function loadRoutines(client) {
  const ctx = await client.getContext(ROUTINES_SLOT);
  if (ctx?.locked) throw new ProtocolError('routine schedule is locked. open the correct circle to view it.');
  return parseRoutinesDoc(ctx);
}
export async function saveRoutines(client, routines, expectedRev = 0, agent = 'owner') {
  const body = JSON.stringify({ version: 1, routines }, null, 2);
  const doc = { slot: ROUTINES_SLOT, title: 'autonomous routines & cron schedule', tags: ['routines', 'cron'], pin: false };
  const saved = await client.putContext({ ...doc, body, expectedRev, agent });
  if (!saved?.ok) throw new RpcError('circle did not confirm the schedule update. refresh before retrying.');
  return saved;
}
export const sameRoutine = (a, b) =>
  Boolean(a && b && ['id', 'agent', 'task', 'name', 'schedule'].every(key => a[key] === b[key]));
export async function recordRoutineResult(client, job, status, agent) {
  const { routines, rev } = await loadRoutines(client);
  const current = routines.find(r => r.id === job.id);
  if (!sameRoutine(current, job) || (current.last_run || null) !== (job.last_run || null))
    throw new ProtocolError('the routine changed during this run.');
  Object.assign(current, { last_run: new Date().toISOString(), last_status: status });
  return (await saveRoutines(client, routines, rev, agent), routines);
}
export function createRoutineRecord({ name, schedule, agent, task }) {
  const [safeName, safeTask] = [sanitizeRoutineLabel(name).slice(0, 80), String(task || '').trim()];
  if (!safeName || !safeTask) throw new ValidationError(!safeName ? 'routine name required' : 'routine task prompt required');
  schedule = validateCronExpr(schedule);
  const slug =
    safeName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 20) || 'job';
  const head = { id: slug + '-' + crypto.randomBytes(2).toString('hex'), name: safeName, schedule, agent: cleanAgent(agent) };
  return { ...head, task: safeTask, enabled: true, last_run: null, last_status: '' };
}
export function formatCrontabLine(routine, { cliPath = '', nodeBin = process.execPath } = {}) {
  if (typeof routine?.id !== 'string' || !ROUTINE_ID_RE.test(routine.id)) throw new ValidationError('invalid routine id');
  const schedule = validateCronExpr(routine.schedule);
  const quote = s => {
    if (!path.isAbsolute(s) || /[\x00-\x1f\x7f%]/.test(s)) throw new ValidationError('invalid cron executable path');
    return "'" + s.replaceAll("'", "'\\''") + "'";
  };
  const bin = cliPath ? quote(nodeBin) + ' ' + quote(path.resolve(cliPath)) : 'octra';
  return `${schedule} ${bin} cron run ${routine.id} >> "$HOME/.octra/cron-${routine.id}.log" 2>&1 # octra-routine:${routine.id}`;
}
export function installLocalCrontab(routines, { cliPath = '', nodeBin = process.execPath } = {}) {
  const current = spawnSync('crontab', ['-l'], { env: childEnvironment(), encoding: 'utf8', timeout: 5000 });
  if (current.error || (current.status !== 0 && !(current.status === 1 && /no crontab for/i.test(current.stderr || ''))))
    throw new IoError('unable to read the current crontab. no schedules were changed.', { cause: current.error });
  const baseLines = (current.status === 0 ? current.stdout : '').split('\n').filter(line => !line.includes('# octra-routine:'));
  while (baseLines.length && !baseLines.at(-1).trim()) baseLines.pop();
  const added = routines.filter(r => r.enabled).map(r => formatCrontabLine(r, { cliPath, nodeBin }));
  const next = [...baseLines, ...added, ''].join('\n');
  const res = spawnSync('crontab', ['-'], { env: childEnvironment(), input: next, encoding: 'utf8', timeout: 5000 });
  if (res.error || res.status !== 0) {
    const msg = (res.stderr || res.stdout || res.error?.message || '').trim();
    throw new IoError(`crontab install failed: ${msg}`, { cause: res.error });
  }
  return { installed: added.length, lines: added };
}
export function checkLocalRunnerStatus(routines = []) {
  const probe = spawnSync('crontab', ['-l'], { env: childEnvironment(), encoding: 'utf8', timeout: 3000 });
  const detailNone = 'no matching local crontab entry found. saved routines wait for a connected runner.';
  const none = installedIds => ({ state: 'none', label: 'no runner connected', detail: detailNone, installedIds });
  if (!probe.error && probe.status === 1 && /no crontab for/i.test(probe.stderr)) return none([]);
  if (probe.error || probe.status !== 0)
    return { state: 'unknown', label: 'runner status unknown', detail: 'unable to read crontab status.', installedIds: [] };
  const activeLines = probe.stdout.split('\n').filter(line => !/^\s*#/.test(line));
  const ids = activeLines.flatMap(l => Array.from(l.matchAll(/#\s*octra-routine:([a-z0-9_-]+)/gi), m => m[1]));
  const installedIds = [...new Set(ids)];
  const enabled = (Array.isArray(routines) ? routines : []).filter(r => r?.enabled);
  const count = enabled.filter(r => installedIds.includes(r.id)).length;
  if (!installedIds.length || (enabled.length && !count)) return none(installedIds);
  const detail = 'runs only while this device is awake and the agent session is unlocked.';
  const partial = count < enabled.length,
    label = 'local crontab (' + count + (partial ? '/' + enabled.length + ' routines' : ' active') + ')';
  return { state: partial ? 'partial' : 'local', label, detail, installedIds };
}
export function buildCloudRoutineGuide(routine, { circleId = '', network = 'devnet' } = {}) {
  const safeName = sanitizeRoutineLabel(routine?.name, routine?.id || 'routine').slice(0, 80);
  const [safeAgent, safeSchedule] = [cleanAgent(routine?.agent), validateCronExpr(routine?.schedule)];
  return `routine: ${safeName} (${safeSchedule}) -> @${safeAgent}
circle: ${circleId || '(active circle)'} (${network})
1. always-on VPS / linux crontab (recommended when laptop sleeps)
   ${formatCrontabLine(routine)}
   unlock the daemon on the VPS with "octra unlock --ttl 86400" or run headless.
2. cloud routines (claude code routines / codex cloud / antigravity automation)
   schedule : ${safeSchedule}
   setup    : install octra-cli (npm i -g octra-cli), connect circle with OCTRA_CIRCLE + vault password secret, unlock session.
   prompt   : ${String(routine.task || '').replace(/[\r\x00-\x08\x0b-\x1f\x7f]/g, ' ')}`;
}
