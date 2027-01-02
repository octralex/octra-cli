import * as helpers from '../lib/ui-helpers.js';
import fs from 'node:fs';
import * as cli from './parse.js';
import { workspaceOperation } from '../lib/workspace-ops.js';
import { withSaveProgress } from '../lib/terminal.js';
import { loadHandoffReviews, clearChatHistory, syncChatReset } from '../lib/session.js';
import { summarizeResumeWork, resumeSummaryFields } from '../lib/resume.js';
import { runRecordCommand } from './cmd-records.js';
import { errorMessage, AuthError } from '../lib/errors.js';
import { loadCustomAgents, inspectCustomAgent } from '../lib/custom-agents.js';
import { showTable } from '../lib/cli-output.js';
import { spawn } from 'node:child_process';
import { parseEnvValues } from '../lib/workspace.js';
import { childEnvironment, addSecretEnvironment } from '../lib/process-env.js';
import { portalSelect } from '../lib/portal.js';
import { CIRCLE_RE } from '../lib/crypto.js';
import * as sync from '../lib/chat-sync.js';
export async function files({ isAgentSubprocess, opts, activeSock, unlockDirect, session, pos, prepared }) {
  if (['checkout', 'push'].includes(pos[0]) && cli.resolveTarget(opts).workspaceMode === 'local')
    helpers.invalid('requires an encrypted onchain Circle. run "octra backup"');
  const runWorkspace = async req => {
    if (isAgentSubprocess || opts['as-agent']) helpers.invalid('workspace files require a personal octra session', AuthError);
    if (req.options?.expandOnce && activeSock)
      helpers.invalid('lock the current session before authorizing a paid expansion', AuthError);
    const direct = activeSock ? null : await unlockDirect();
    const save = report => (activeSock ? session('workspace_record', req, report) : workspaceOperation(direct, req, report));
    return withSaveProgress(save, !!req.options?.confirm && !opts.json);
  };
  return runRecordCommand(pos, opts, runWorkspace, prepared);
}
const paging = (opts, limit = 25) => ({ page: Number(opts.page || 1), limit: Number(opts.limit || limit) });
export function ctx({ pos, opts, callOp }) {
  const [, sub = 'ls', slot] = pos;
  const get = () => helpers.readContext(slot, () => callOp('ctx_get', { slot }));
  const save = p => callOp('ctx_put', p);
  const list = () => callOp('ctx_list', { ...paging(opts), includeArchived: !!opts.all });
  const show = async () => cli.printRecord(await get(), opts, 'body');
  const put = () => {
    const body = opts.file || opts.body !== undefined ? recordBody(opts) : pos.slice(3).join(' ');
    if (!body) helpers.invalid('provide --body or --file');
    const fields = helpers.noteFields(opts, slot, body, opts.agent || cli.caller());
    return save({ ...fields, expectedRev: cli.parseRevisionOpt(opts), archive: !!opts.archive });
  };
  const archive = async () => {
    const cur = (await get()) || helpers.invalid('context not found: ' + slot);
    if (cur.locked) helpers.invalid('cannot archive a locked context');
    return save(helpers.archiveNote(cur, opts.agent || 'cli'));
  };
  return cli.dispatchSub(sub, { ls: list, list, show, get: show, put, set: put, rm: archive, archive });
}
const recordBody = opts => (opts.file ? fs.readFileSync(opts.file, 'utf8') : (opts.body ?? ''));
export async function handoff({ pos, opts, callOp }) {
  const [, sub = 'ls', key] = pos;
  const [agent, refs] = [opts.agent || cli.caller(), helpers.parseList(opts.refs)];
  if (['ls', 'list'].includes(sub))
    return callOp('handoff_list', { status: opts.status || key || 'all', toAgent: opts.to || '', ...paging(opts) });
  if (sub === 'new' || sub === 'create') {
    const title = cli.requireStringOpt(opts.title || pos.slice(2).join(' '), 'title');
    const fields = helpers.handoffFields(opts, title, recordBody(opts), cli.caller());
    return callOp('handoff_create', { ...fields, nextSteps: helpers.parseList(opts.next, '|'), refs });
  }
  const hid = cli.parsePosIntOpt(key, 'handoff ID');
  if (['show', 'get'].includes(sub)) {
    const data = await callOp('handoff_get', { hid, includeNotes: true });
    if (!data) process.exitCode = 1;
    return data ?? null;
  }
  const save = (op, params, fn) => callOp('handoff_' + op, { hid, ...params }, c => fn(c, params));
  const text = pos.slice(3).join(' ');
  if (sub === 'claim')
    return save('claim', { lease: Number(opts.lease || 300), agent, note: opts.note || '' }, (c, p) => c.claimHandoff(hid, p));
  if (sub === 'note') return save('note', { agent, body: opts.body || text, refs }, (c, p) => c.addHandoffNote(hid, p));
  if (['done', 'release', 'cancel'].includes(sub)) {
    const status = sub === 'cancel' ? 'cancelled' : sub;
    const params = { status, agent, summary: opts.summary || text, body: opts.body || '', refs };
    return save('status', params, (c, p) => c.updateHandoffStatus(hid, status, p));
  }
  helpers.invalid(`unknown handoff subcommand: ${sub}`);
}
export async function resume({ callOp, activeSock, opts, session }) {
  const readNote = slot => callOp('ctx_get', { slot });
  const query = { status: 'all', page: 1, limit: Number.MAX_SAFE_INTEGER };
  const jobs = () => callOp('handoff_list', query);
  const [charter, decisions, hfRes] = await Promise.all([readNote('memory/charter'), readNote('memory/decisions'), jobs()]);
  const [memory, handoffs, details] = [[charter, decisions].filter(Boolean), hfRes?.handoffs || [], new Map()];
  const target = cli.resolveTarget(opts);
  const wsId = activeSock?.workspace_id || activeSock?.circle_id || target.workspaceId || target.circleId;
  const reviews = wsId ? loadHandoffReviews(wsId) : {};
  const top = summarizeResumeWork({ handoffs, handoffReviews: reviews }).primaryJob?.raw;
  const unavailable = key => err => cli.warn(key + ' unavailable: ' + errorMessage(err));
  if (top && (top.notes || top.status === 'done')) {
    const full = await callOp('handoff_get', { hid: top.hid, includeNotes: true }).catch(unavailable('handoff details'));
    if (full) details.set(top.hid, full);
  }
  const queue = activeSock && (await session('wallet_proposals', { status: 'pending' }).catch(unavailable('approvals')));
  const [approvals, customAgents] = [queue?.proposals || [], loadCustomAgents().map(inspectCustomAgent)];
  const summary = summarizeResumeWork({ memory, handoffs, details, approvals, handoffReviews: reviews, customAgents });
  if (opts.json || !process.stdout.isTTY) {
    const { charter, lastDecision: last_decision, primaryJob, jobs, pendingApprovals } = summary;
    const primary_job = primaryJob ? { ...primaryJob, raw: undefined } : null;
    return { charter, last_decision, primary_job, open_jobs_count: jobs.length, pending_approvals: pendingApprovals.length };
  }
  showTable('resume work', resumeSummaryFields(summary));
}
export async function secret({ pos, opts, callOp, isAgentSubprocess }) {
  const [, sub = 'ls', name] = pos;
  if (['ls', 'list'].includes(sub))
    return callOp('secret_list', { ...paging(opts, 30), kind: opts.kind || 'all', includeArchived: !!opts.all });
  if (sub === 'set' || sub === 'put') {
    const value = await cli.secretInput(opts, opts.value, 'secret value for ' + name + ': ');
    const env = opts.kind === 'env' ? parseEnvValues(value) : null;
    return callOp('secret_put', { ...helpers.secretFields(opts, name, value), env, expectedRev: cli.parseRevisionOpt(opts) });
  }
  if (sub === 'get' || sub === 'show') {
    if (opts['legacy-recovery']) {
      if (isAgentSubprocess || !process.stdin.isTTY || !process.stdout.isTTY || opts.raw || opts.json)
        helpers.invalid('legacy recovery requires an interactive owner terminal', AuthError);
      const client = await cli.getUnlockedClient(opts);
      const body = ['use a private terminal. inspect this entry and save it again in the owner vault format.'];
      const review = { title: 'recover a legacy entry', action: 'reveal this record here', word: 'RECOVER' };
      await cli.confirm({ ...review, body, fields: [['record', name]] });
      const legacy = await client.recoverLegacySecret(name);
      if (!legacy) helpers.invalid('unavailable record. check its name or numeric ID');
      const bodyText = JSON.stringify(legacy, null, 2);
      if (!cli.prompts) return console.log(bodyText);
      cli.prompts.spinner?.stop();
      const panel = { title: 'legacy entry', version: cli.readVersion(), body: [bodyText], ...helpers.escapeTo('exit', 'hide') };
      await portalSelect({ ...panel, choices: [helpers.option('exit', 'hide and exit')] });
      return;
    }
    const callerRole = isAgentSubprocess ? 'agent' : 'owner';
    return cli.printRecord(await callOp('secret_get', { name, callerRole }), opts, 'value');
  }
  if (sub === 'rm' || sub === 'archive') {
    const cur = await callOp('secret_get', { name, callerRole: 'owner' });
    if (!cur) helpers.invalid(`secret "${name}" not found`);
    return callOp('secret_put', helpers.archiveSecret(cur));
  }
  helpers.invalid(`unknown secret subcommand: ${sub}`);
}
export async function exec({ opts, passthrough, pos, isAgentSubprocess, callOp }) {
  const [names, execArgs] = [helpers.parseList(opts.secret), passthrough.length ? passthrough : pos.slice(1)];
  if (!names.length || !execArgs.length) helpers.invalid('usage: octra exec --secret <name1,name2> -- <command...>');
  if (isAgentSubprocess) helpers.invalid('exec requires the owner', AuthError);
  const injected = childEnvironment();
  for (const name of names) addSecretEnvironment(injected, await callOp('secret_get', { name, callerRole: 'env' }));
  const code = await new Promise((resolve, reject) => {
    const child = spawn(execArgs[0], execArgs.slice(1), { stdio: 'inherit', env: injected });
    child.on('error', reject);
    child.on('exit', (c, sig) => resolve(c ?? (sig ? 1 : 0)));
  });
  if (code !== 0) process.exitCode = code;
}
export const members = async ({ callOp }) => callOp('member_list');
export async function member({ pos, opts, callOp }) {
  if (pos[1] === 'add') {
    const params = { addr: pos[2], role: Number(opts.role || 0), encPubkey: opts.pubkey || '', label: opts.label || '' };
    return callOp('member_add', params);
  }
  helpers.invalid('usage: octra member add <oct...> [--role 0|1] [--pubkey <b64>] [--label "..."]');
}
export async function chat({ pos, opts, activeSock }) {
  const sub = pos[1] || 'sync';
  if (sub !== 'sync') helpers.invalid('usage: octra chat sync [status|enable|pause|resume|off|memory-only|cap <oct>|now]');
  const action = (pos[2] || 'status').toLowerCase();
  const { cfg, network, circleId, workspaceMode } = cli.resolveTarget(opts);
  if (workspaceMode === 'local') helpers.invalid('requires an encrypted onchain Circle. run "octra backup"');
  if (!CIRCLE_RE.test(circleId)) helpers.invalid('no circle configured (run "octra init" or "octra join --circle <oct...>")');
  const scope = { network, circleId, owner: activeSock?.address || (cfg.circle_id === circleId ? cfg.owner || '' : '') };
  const pol = sync.loadChatSyncPolicy(scope);
  const budget = ({ max_budget_ou: cap, spent_ou: used }) => ({
    max_budget_ou: cap,
    spent_ou: used,
    remaining_budget_ou: Math.max(0, cap - used)
  });
  const save = (changes, fields) => {
    const saved = sync.saveChatSyncPolicy(scope, { ...pol, ...changes });
    return { chat_sync: true, ok: true, mode: saved.mode, ...fields(saved) };
  };
  const resumed = { paused: false, pause_reason: '' };
  if (action === 'resume' && opts['retry-unknown']) helpers.invalid('use chat sync now --retry-unknown');
  if (action === 'status') {
    const { mode, paused, pause_reason, consented_at } = pol;
    return { chat_sync: true, network, circle_id: circleId, mode, paused, pause_reason, consented_at, ...budget(pol) };
  }
  if (action === 'enable' || action === 'on') {
    const capOu = helpers.isPresent(opts.cap)
      ? helpers.parseSyncCapOu(opts.cap)
      : pol.max_budget_ou || sync.DEFAULT_CHAT_SYNC_CAP_OU;
    if (!opts.yes) {
      if (!process.stdin.isTTY) helpers.invalid('pass --yes to confirm encrypted onchain chat sync and spending cap', AuthError);
      await cli.confirm({
        title: 'encrypted circle chat sync',
        word: 'yes',
        action: 'enable sync',
        fields: helpers.syncConsent(capOu)
      });
    }
    const consented_at = pol.consented_at || new Date().toISOString();
    const note = 'sync enabled for new eligible turns. previous device chat stays local.';
    return save({ ...resumed, mode: 'sync', consented_at, max_budget_ou: capOu }, s => ({ ...budget(s), note }));
  }
  if (action === 'pause') return save({ paused: true, pause_reason: 'paused by user' }, () => ({ paused: true }));
  if (action === 'resume') return save(resumed, () => ({ paused: false, retry_unknown: false }));
  if (action === 'off' || action === 'device')
    return save({ ...resumed, mode: 'device' }, () => ({ note: 'chat stays on this device only (0 OCT).' }));
  if (action === 'memory-only')
    return save({ ...resumed, mode: 'memory-only' }, () => {
      clearChatHistory(circleId);
      sync.clearChatSyncLocalFiles(scope);
      return { note: 'memory-only chat enabled, local chat files removed.' };
    });
  if (action === 'cap') {
    const val = (pos[3] ?? opts.cap) || helpers.invalid('usage: octra chat sync cap <oct>');
    return save({ max_budget_ou: helpers.parseSyncCapOu(val) }, budget);
  }
  if (action === 'now') {
    const engine = sync.createChatSyncEngine({ client: await cli.getUnlockedClient(opts), network });
    try {
      if (opts['retry-unknown']) engine.resume({ retryUnknown: true });
      const pulled = await engine.pull();
      const status = await engine.flush();
      const pullErr = pulled && pulled.ok === false && !pulled.skipped ? pulled.error || 'chat sync pull failed' : '';
      const flushErr = status.persistence_error || (status.badge === 'paused' && status.pause_reason) || '';
      const err = pullErr || flushErr;
      if (err) process.exitCode = 1;
      return { chat_sync: true, ok: !err, ...(err && { error: err }), ...status };
    } finally {
      engine.stop();
    }
  }
  helpers.invalid(`unknown chat sync subcommand: ${action}`);
}
export async function clear({ opts, activeSock }) {
  const { cfg, network, workspaceMode, workspaceId, circleId } = cli.resolveTarget(opts);
  const wsId = activeSock?.workspace_id || activeSock?.circle_id || workspaceId || circleId || '';
  const owner = activeSock?.address || (cfg.circle_id === circleId ? cfg.owner || '' : '');
  if (wsId) {
    clearChatHistory(wsId);
    if (workspaceMode !== 'local' && circleId) sync.markCliLocalClear({ network, circleId, owner });
  }
  const note =
    workspaceMode === 'local'
      ? 'local chat cleared (0 OCT).'
      : 'local chat cleared (0 OCT). use "octra reset-devices" to write a cross-device circle reset marker.';
  return { ok: true, scope: 'device-local', cost_oct: '0', workspace_id: wsId || null, circle_id: circleId || null, note };
}
export async function resetDevices({ callOp, opts, activeSock }) {
  const res = await callOp('chat_clear', { agent: opts.agent || 'owner' }, syncChatReset);
  const target = cli.resolveTarget(opts);
  const wsId = activeSock?.workspace_id || activeSock?.circle_id || target.workspaceId || target.circleId;
  if (wsId && !res?.checked) clearChatHistory(wsId);
  return res;
}
