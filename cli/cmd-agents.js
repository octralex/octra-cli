import { dispatchSub, cliPath, parseList, computeOptions, confirm } from './parse.js';
import { runSessionDaemonFromStdin, activeSocketPath } from '../lib/session.js';
import { loadSettings } from '../lib/settings.js';
import { startMcpServer } from '../lib/mcp.js';
import * as localApi from '../lib/local-model.js';
import * as customApi from '../lib/custom-agents.js';
import { showTable, agentRows } from '../lib/cli-output.js';
import * as providers from '../lib/agents.js';
import { normalizeFolderGrant } from '../lib/access.js';
import { invalid, storeModel, storeComputeModel } from '../lib/ui-helpers.js';
import { getAgentModel, PROVIDER_MODELS, saveAgentModel } from '../lib/models.js';
import { CIRCLE_RE } from '../lib/crypto.js';
import { parseComputeModelConfig, validateComputeSpec } from '../lib/compute.js';
import path from 'node:path';
import * as routinesApi from '../lib/routines.js';
import { defaultStateDir, readJsonOrDefault, writeAtomic } from '../lib/fs-safe.js';
import { errorMessage, AuthError } from '../lib/errors.js';
import { clean } from '../lib/terminal.js';
const ttySafe = (text, stream) => (stream?.isTTY ? clean(text, true) : text);
export const daemon = () => runSessionDaemonFromStdin();
export const mcp = () => startMcpServer();
function launchOptions(agent, opts, activeSock, client) {
  const folderGrant = opts.dir
    ? normalizeFolderGrant({ path: opts.dir, mode: opts['dir-mode'] || 'read', turns: 1, agent })
    : null;
  const sessionSock = activeSock ? activeSocketPath() : null;
  const expectedSession = activeSock
    ? {
        session_id: activeSock.session_id || '',
        workspace_mode: activeSock.workspace_mode || (activeSock.circle_id ? 'circle' : 'local'),
        workspace_id: activeSock.workspace_id || activeSock.circle_id || '',
        circle_id: activeSock.circle_id || null,
        address: activeSock.address || '',
        rpc_url: activeSock.rpc_url || ''
      }
    : null;
  const access = { folderGrant, allowUnrestricted: !!opts['allow-local-tools'] };
  return { client: activeSock ? null : client, sessionSock, expectedSession, cloudCliPath: cliPath, ...access };
}
export async function subscriptions({ cmd, pos, opts }) {
  const name = pos[1];
  const targets = () => (!name || name === 'all' ? providers.AGENT_IDS : [providers.resolveAgentId(name)]);
  if (cmd === 'disconnect') return targets().map(id => providers.unwireAgentIntegration(id));
  const results = [];
  if (cmd === 'subs') results.push(...(await providers.inspectAllAgentsAsync()));
  else {
    const config = { forceLogin: !!opts.login, skipLogin: !!opts['skip-login'], cloudCliPath: cliPath };
    for (const id of targets()) results.push(await providers.connectAgent(id, config));
    if (results.some(r => !r.ok)) process.exitCode = 1;
  }
  if (opts.json || opts.raw || !process.stdout.isTTY) return results;
  const detail = r => [providers.agentDisplayName(r.id), r.ok ? r.wired.detail : r.error];
  showTable('agents', cmd === 'subs' ? agentRows(results) : results.map(detail));
}
export async function agent({ pos, opts }) {
  const [, sub = 'ls', target] = pos,
    id = target || opts.id;
  const list = () => {
    const agents = customApi.loadCustomAgents().map(customApi.inspectCustomAgent);
    return { agents, count: agents.length };
  };
  const init = () =>
    opts.json
      ? { prompt: customApi.buildCustomAgentInitPrompt({ cliPath }) }
      : console.log(customApi.buildCustomAgentInitPrompt({ cliPath }));
  const add = () => {
    const { name = id, url = '', command = opts.cmd || '', type = url ? 'openai' : 'cli', model: default_model = '' } = opts;
    const args = opts.args ? opts.args.trim().split(/\s+/) : ['-p', '{{prompt}}'];
    const [model_flag, context_window] = [opts['model-flag'] || '', Number(opts['context-window'] || 128000)];
    const allow_insecure = Boolean(opts['allow-insecure']);
    return {
      ok: true,
      ...customApi.saveCustomAgent({
        id,
        name,
        type,
        command,
        url,
        args,
        model_flag,
        default_model,
        context_window,
        allow_insecure
      })
    };
  };
  const remove = () => {
    const removed = customApi.removeCustomAgent(id);
    if (!removed) process.exitCode = 1;
    return { ok: removed, id, removed };
  };
  return dispatchSub(sub, { ls: list, list, init, add, rm: remove, remove });
}
export async function run({ unlockDirect, pos, endpointTurn, opts, activeSock }) {
  const target = pos[1]?.toLowerCase();
  const customHit = customApi.loadCustomAgents().find(c => c.id === target);
  const agentId = customHit?.id || providers.resolveAgentId(target, false);
  if (agentId === 'local' || customHit?.type === 'openai') {
    const res = await endpointTurn(customHit, localApi.localTaskOptions(opts, pos.slice(2)));
    if (res.code) process.exitCode = res.code;
    return opts.json ? res : console.log(ttySafe(res.stdout, process.stdout));
  }
  if (!providers.AGENT_IDS.includes(agentId) && !customHit)
    invalid('usage: octra run <local|claude|codex|kimi|antigravity|custom-id> [options]');
  const options = launchOptions(agentId, opts, activeSock, activeSock ? null : await unlockDirect());
  const task = { handoffId: opts.handoff ? Number(opts.handoff) : null, ctxSlots: parseList(opts.ctx), claim: !!opts.claim };
  const [prompt, cwd] = [opts.prompt || pos.slice(2).join(' '), opts.cwd || process.cwd()];
  const res = await providers.launchAgent(agentId, { ...options, ...task, prompt, printMode: !!opts.print, cwd });
  if (res.code !== 0) process.exitCode = res.code;
  if (!opts.print) return;
  if (opts.json) return res;
  if (res.stdout) console.log(ttySafe(res.stdout, process.stdout));
  if (res.stderr) console.error(ttySafe(res.stderr, process.stderr));
}
export async function model({ pos, opts }) {
  const [sub, customList] = [pos[1] || 'show', customApi.loadCustomAgents()];
  if (sub === 'show' || sub === 'get') {
    const settings = loadSettings();
    const model = parseComputeModelConfig(settings.compute_model);
    const local = localApi.parseLocalModelConfig(settings.local_model)?.model || null;
    const builtIn = Object.fromEntries(providers.AGENT_IDS.map(id => [id, getAgentModel(id)]));
    const extra = Object.fromEntries(customList.map(({ id }) => [id, getAgentModel(id, { customAgents: customList })]));
    const onchain = model ? (model.label || model.circle_id) + ' (devnet preview)' : 'coming soon';
    return { configured: Boolean(model), model, agent_models: { local, ...builtIn, ...extra, onchain } };
  }
  const target = (pos[2] || '').toLowerCase();
  const isCompute = opts.circle || opts['graph-root'] || opts['model-root'] || CIRCLE_RE.test(pos[2] || '');
  const clear = ['clear', 'rm'].includes(sub);
  const provider = clear ? !['onchain', 'compute'].includes(target) : sub === 'set' && pos[3] && !isCompute;
  if (target && provider) {
    const isCustom = customList.some(c => c.id === target);
    const id = isCustom ? target : providers.resolveAgentId(target, false);
    if (!PROVIDER_MODELS[id] && !isCustom) invalid('unknown provider: ' + target);
    const model = clear ? '' : pos.slice(3).join(' ').trim();
    saveAgentModel(id, model);
    const result = clear ? { cleared: true, default_model: getAgentModel(id, { customAgents: customList }) } : { model };
    return { ok: true, agent: id, ...result };
  }
  if (clear) {
    storeModel('compute_model', null);
    return { ok: true, cleared: true };
  }
  if (sub === 'set') {
    const label = opts.label || opts.name || '';
    const [circle_id, method_name] = [opts.circle || pos[2] || '', opts.method || pos[3] || 'infer'];
    const spec = validateComputeSpec({ label, circle_id, method_name, ...computeOptions(opts) });
    return { ok: true, configured: true, model: storeComputeModel(spec, typeof opts.template === 'string' ? opts.template : '') };
  }
  invalid(`unknown model subcommand: ${sub} (use show, set, or clear)`);
}
export async function local({ pos, opts }) {
  const detect = async () => {
    const runtimes = await localApi.probeLocalRuntimes();
    return { detected: runtimes.length, runtimes };
  };
  const show = () => {
    const local_model = localApi.parseLocalModelConfig(loadSettings().local_model);
    return { configured: !!local_model, local_model };
  };
  const clear = () => (storeModel('local_model', null), { ok: true, cleared: true });
  const set = () => {
    const { url = 'http://127.0.0.1:11434/v1', model = pos[2] || '', label = opts.name || '' } = opts;
    const spec = localApi.validateLocalModelConfig({
      url,
      model,
      label,
      token_secret: opts['token-secret'] || '',
      max_tool_rounds: opts['max-rounds'],
      allow_insecure: !!opts['allow-insecure']
    });
    storeModel('local_model', spec);
    return { ok: true, configured: true, local_model: spec };
  };
  return dispatchSub(pos[1] || 'show', { detect, probe: detect, show, get: show, clear, rm: clear, set });
}
export async function cron({ pos, activeSock, unlockDirect, sessionWorkspace, opts, endpointTurn, hasOwner, session }) {
  const cronStateFile = path.join(defaultStateDir(), 'cron-state.json');
  const readLocalCronState = () => {
    const d = readJsonOrDefault(cronStateFile, null);
    if (d !== null && (typeof d !== 'object' || Array.isArray(d))) invalid('invalid cron state');
    return d || {};
  };
  const saveLocalCronRun = (cid, jobId, status) => {
    const state = readLocalCronState();
    state[`${cid}:${jobId}`] = { last_run: new Date().toISOString(), last_status: status };
    writeAtomic(cronStateFile, JSON.stringify(state, null, 2));
  };
  const sub = pos[1] || 'ls';
  const client = activeSock ? sessionWorkspace() : await unlockDirect();
  const wsId = client.workspaceId || client.circleId || '';
  const [{ routines, rev }, localCron] = [await routinesApi.loadRoutines(client), readLocalCronState()];
  const save = next => routinesApi.saveRoutines(client, next, rev, opts.handle || client.handle || 'owner');
  if (sub === 'ls' || sub === 'list') {
    const merged = routines.map(r => {
      const loc = localCron[wsId + ':' + r.id];
      return loc?.last_run && (!r.last_run || loc.last_run > r.last_run)
        ? { ...r, last_run: loc.last_run, last_status: loc.last_status }
        : r;
    });
    const runner_status = routinesApi.checkLocalRunnerStatus(merged, { workspaceId: wsId });
    const templates = routinesApi.ROUTINE_TEMPLATES.map(({ id, name, schedule }) => ({ id, name, schedule }));
    return { count: merged.length, runner_status, routines: merged, templates };
  }
  if (sub === 'add') {
    const tpl = opts.template ? routinesApi.ROUTINE_TEMPLATES.find(t => t.id === opts.template) : null;
    const [name, schedule] = [opts.name || tpl?.name || pos[2] || '', opts.schedule || tpl?.schedule || '*/15 * * * *'];
    const task = opts.task || opts.prompt || tpl?.task || pos.slice(3).join(' ');
    const rec = routinesApi.createRoutineRecord({ name, schedule, agent: opts.agent || 'codex', task });
    return { ok: true, routine: rec, tx_hash: (await save([...routines, rec])).tx_hash };
  }
  if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
    const id = pos[2];
    const next = routines.filter(r => r.id !== id);
    if (next.length === routines.length) invalid(`routine "${id}" not found`);
    return { ok: true, removed: id, tx_hash: (await save(next)).tx_hash };
  }
  if (sub === 'install') {
    const previewLines = routines
      .filter(r => r.enabled)
      .map(r => routinesApi.formatCrontabLine(r, { cliPath, workspaceId: wsId }));
    if (!opts.yes) {
      if (!process.stdin.isTTY) invalid('non-interactive crontab install requires an explicit --yes', AuthError);
      const body = previewLines.length ? previewLines : ['this removes all existing octra routine entries for this workspace.'];
      await confirm({ title: 'review scheduled routines', action: 'install crontab', body });
    }
    return { ok: true, ...routinesApi.installLocalCrontab(routines, { cliPath, workspaceId: wsId }) };
  }
  const id = pos[2];
  const job = id ? routines.find(r => r.id === id) : routines[0];
  if (!['export', 'guide', 'run'].includes(sub)) invalid('usage: octra cron <ls|add|run|rm|install|export>');
  if (!job) invalid(id ? `routine "${id}" not found` : 'no routines configured yet');
  if (sub !== 'run') {
    const guide = routinesApi.buildCloudRoutineGuide(job, { circleId: wsId, network: client.network });
    return opts.json ? { routine: job, guide } : console.log(guide);
  }
  if (!job.enabled) return { ok: true, routine: job.id, skipped: 'paused' };
  const prompt = '[routine: ' + job.name + '] ' + job.task;
  const custom = customApi.loadCustomAgents().find(c => c.id === job.agent && c.type === 'openai');
  let res, warning;
  const config = launchOptions(job.agent, opts, activeSock, client);
  try {
    res =
      job.agent === 'local' || custom
        ? await endpointTurn(custom, { prompt, promptLocalOnly: false }, activeSock ? null : client)
        : await providers.launchAgent(job.agent, { ...config, prompt, printMode: true });
  } finally {
    try {
      const [status, agent] = [res && !res.code ? 'ok' : 'error', client.handle || 'owner'];
      if (!activeSock) await routinesApi.recordRoutineResult(client, job, status, agent);
      else if (hasOwner()) await session('cron_record_run', { job, status, agent });
      else saveLocalCronRun(wsId, job.id, status);
    } catch (err) {
      warning = 'run status was not saved. ' + errorMessage(err);
      if (!opts.json || !res) console.error(warning);
    }
  }
  if (res.code) process.exitCode = res.code;
  return opts.json
    ? { ok: !res.code, routine: job.id, ...res, warning }
    : console.log(ttySafe(res.stdout || res.stderr || '', process.stdout));
}
