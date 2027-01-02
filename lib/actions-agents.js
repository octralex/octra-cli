import { agentState, openWork, agentName, handle, connected, sectionItems } from './workspace.js';
import { invalid, labels, rows, option as opt, storeModel, storeComputeModel } from './ui-helpers.js';
import { shortModelName, getAgentModel, PROVIDER_MODELS, saveAgentModel } from './models.js';
import * as custom from './custom-agents.js';
import { isLocalOnlyHandoff } from './agent-names.js';
import { connectAgent, unwireAgentIntegration, resolveAgentId } from './agents.js';
import { DEFAULT_COMPUTE_LIMITS, validateComputeSpec, buildModelPromptParams } from './compute.js';
import { isLoopbackUrl } from './rpc.js';
import { probeLocalRuntimes, validateLocalModelConfig, normalizeLocalBaseUrl } from './local-model.js';
import * as jobs from './routines.js';
import { ValidationError } from './errors.js';
export function agentsActions(app, ui) {
  const { ask, askForm, pick, confirm, info, open, notify, client, refresh, busy, liveGuard } = ui;
  const optional = { optional: true };
  const providers = () =>
    sectionItems(app, 'agents').map(({ id }) => opt(id, agentName(id, app.customAgents), getAgentModel(id, app)));
  const chat = id => {
    ui.setDefault(id);
    open('home');
  };
  const reload = () => (app.customAgents = custom.loadCustomAgents().map(custom.inspectCustomAgent));
  const remove = liveGuard(async id => {
    if (!(await confirm('remove custom agent', [['id', id]], 'remove'))) return;
    custom.removeCustomAgent(id);
    reload();
    if (app.activeAgent === id) ui.rememberActiveAgent('');
    notify('removed @' + id);
  });
  async function addCustomAgent() {
    const types = { cli: 'CLI harness', openai: 'OpenAI compatible endpoint', init: 'self-setup prompt' };
    const type = await pick('custom agent', labels({ ...types, remove: app.customAgents.length && 'remove agent' }));
    if (type === 'init')
      return info('self-setup prompt', custom.buildCustomAgentInitPrompt({ cliPath: ui.cloudCliPath || 'octra' }));
    if (app.demo) return ui.previewOnly('custom agent');
    if (type === 'remove') {
      const agents = app.customAgents.map(a => opt(a.id, a.label || a.id));
      return remove(await pick('remove agent', agents));
    }
    const id = (await ask('custom agent · id', 'lowercase handle')).toLowerCase();
    const name = await ask('custom agent · display name', 'name', { value: id });
    const manifest = { id, name, type };
    if (type === 'cli') {
      const basic = { command: 'CLI binary', args: 'use {{prompt}}' };
      const fields = { ...basic, model_flag: ['model flag', optional], default_model: ['model id', optional] };
      const values = await askForm(name, fields, { args: '-p {{prompt}}', model_flag: '--model' });
      Object.assign(manifest, values, { args: values.args.trim().split(/\s+/) });
      const label = await ask('menu action label', 'optional', optional);
      if (label) manifest.menu_actions = [{ label, prompt: await ask(label, 'menu action prompt') }];
    } else {
      manifest.url = await ask(name + ' · url', 'base URL ending in /v1');
      manifest.default_model = await ask(name + ' · default model', 'model id');
    }
    const saved = custom.saveCustomAgent(manifest);
    reload();
    open('agents', saved.manifest.id);
    notify('added @' + id);
  }
  async function agentMenu(a) {
    const { id, authenticated: ready, manifest } = a;
    if (id === 'local' || id === 'onchain') return modelMenu(id);
    if (a.checking) return notify('still checking this agent');
    const [label, running] = [agentName(id, app.customAgents), app.runs.has(id)];
    const work = openWork(app).filter(h => !isLocalOnlyHandoff(h) && [id, 'any'].includes(h.to_agent));
    const actions = (manifest?.menu_actions || []).map((ma, i) => ['custom:' + i, ma.label, () => ui.runAgent(id, ma.prompt)]);
    const connect = liveGuard(async () => {
      if (!ready && !(await confirm('sign in to ' + label, [], 'sign in', 'opens provider login and connects octra tools')))
        return;
      const run = () => connectAgent(id, { cloudCliPath: ui.cloudCliPath, skipLogin: ready });
      const res = ready ? await run() : await ui.subprocess(run);
      if (!res.ok) throw new ValidationError(res.error || 'agent connection failed');
      await refresh(false, true);
    });
    const disconnect = liveGuard(async () => {
      if (!(await confirm('disconnect ' + label, [], 'remove integration'))) return;
      unwireAgentIntegration(id);
      await refresh(false, true);
    });
    const assign = async () => {
      const choices = work.map(h => opt(h, h.title, '#' + h.hid));
      return ui.executeHandoffInChat(await pick('open work · ' + label, choices), id);
    };
    const prompt = async () => {
      const text = await ask('ask ' + label, 'prompt with circle context');
      return (ui.noSecret?.(text), ui.runAgent(id, text));
    };
    const menu = [
      running && ['stop', 'stop current prompt', () => ui.stopPrompt(id)],
      !running && ready && ['prompt', 'send one prompt', prompt],
      ready && !a.custom && ['launch', 'open agent CLI', () => ui.runAgent(id)],
      ready && ['default', 'use for chat', () => chat(id)],
      ['model', 'change model', () => modelMenu(id), getAgentModel(id, app)],
      ...actions,
      a.custom && ['manifest', 'view manifest', () => info(label, JSON.stringify(manifest, null, 2))],
      a.custom && ['remove', 'remove agent', () => remove(id)],
      ready && work.length && ['work', 'run open handoff', assign],
      ['assign', 'create handoff', () => ui.handoffForm(id)],
      !a.custom && a.installed && ['connect', connected(a) ? 'reconnect' : 'connect', connect],
      !a.custom &&
        !a.installed && ['setup', 'how to connect', () => info(label, 'install CLI then run octra connect ' + handle(id))],
      !a.custom && a.wired && ['disconnect', 'disconnect', disconnect]
    ];
    return ui.menuDispatch(label, menu, agentState(a));
  }
  async function modelMenu(rest = '') {
    const [arg, ...parts] = rest.trim().split(/\s+/),
      raw = arg.toLowerCase();
    if (!raw) return modelMenu(await pick('choose provider', providers(), 'private onchain models are coming soon'));
    if (raw === 'local') return localMenu();
    if (['octra', 'onchain'].includes(raw)) return computeModelMenu();
    const known = id => PROVIDER_MODELS[id] || app.customAgents.some(a => a.id === id);
    let [id, model] = [known(raw) ? raw : resolveAgentId(raw, false), parts.join(' ')];
    if (!known(id) && !model && known(app.activeAgent)) [id, model] = [app.activeAgent, arg];
    if (!known(id)) invalid('unknown provider: ' + arg);
    const [cur, spec] = [getAgentModel(id, app), PROVIDER_MODELS[id]];
    if (!model && spec) {
      const items = spec.models.map(m => opt(m.id, m.label, Math.round(m.context_window / 1000) + 'k context'));
      model = await pick('model · ' + spec.label, [...items, opt('__custom__', 'enter model id')], 'current · ' + cur);
    }
    if (!model || model === '__custom__') model = await ask('model id for ' + id, 'exact id', { value: cur });
    if (app.demo) return ui.previewOnly('save model');
    app.agentModels = saveAgentModel(id, model);
    notify(agentName(id, app.customAgents) + ' model · ' + shortModelName(id, model));
  }
  const [localMenu, computeModelMenu] = [() => configure(true), () => configure(false)];
  async function configure(local) {
    const [id, key] = local ? ['local', 'localModel'] : ['onchain', 'computeModel'];
    const [cur, running] = [app[key], app.runs.has(id)];
    const title = local ? 'local model' : 'octra private onchain (coming soon) · devnet preview';
    const current = { stop: running && 'stop current prompt', default: cur && 'chat with @' + id, view: cur && 'model details' };
    const edit = { detect: local && 'find local models', set: 'configure model', clear: cur && 'remove model' };
    const act = await pick(title, labels(running ? current : { ...current, ...edit }), cur?.url || cur?.circle_id || '');
    if (act === 'stop') return ui.stopPrompt(id);
    if (act === 'default') return chat(id);
    if (act === 'view') return info(title, '', rows(cur));
    if (app.demo) return ui.previewOnly(title);
    if (act === 'clear') {
      if (!(await confirm('clear ' + id + ' model', rows(cur), 'clear'))) return;
      storeModel(local ? 'local_model' : 'compute_model', null);
      app[key] = null;
      if (app.activeAgent === id) ui.rememberActiveAgent('');
      return notify('cleared ' + id + ' model');
    }
    if (!local) {
      const spec = await computeSpec(true);
      const template = await ask('model · params template', 'use {{prompt}}', { ...optional, value: cur?.params_template || '' });
      app.computeModel = storeComputeModel(spec, template);
      return notify('saved devnet preview circle');
    }
    let values;
    if (act === 'detect') {
      busy('checking local runtimes');
      const found = await probeLocalRuntimes();
      busy('');
      const models = found.flatMap(({ url, models }) => models.map(model => opt({ model, url, label: model }, model, url)));
      if (!models.length) return info('no local models', 'start ollama, LM Studio or llama-server and try again');
      values = await pick('local models', models);
    } else {
      const url = await ask('local · endpoint URL', 'OpenAI compatible', { value: cur?.url || 'http://127.0.0.1:11434/v1' });
      const same = cur?.url === normalizeLocalBaseUrl(url);
      const details = { label: ['short name', optional], token_secret: ['vault name', optional] };
      const fields = { model: 'model name', ...details, max_tool_rounds: '0 to 16' };
      const defaults = { max_tool_rounds: 8, ...cur, token_secret: same ? cur.token_secret : '' };
      values = { url, ...(await askForm('local', fields, defaults)), allow_insecure: same && cur.allow_insecure };
    }
    const saved = validateLocalModelConfig(values);
    const warning = 'endpoint receives prompts and included circle context including local-only notes and handoffs';
    if (!isLoopbackUrl(saved.url) && !(await confirm('use remote model', rows(saved), 'use endpoint', warning))) return;
    storeModel('local_model', saved);
    app.localModel = saved;
    ui.rememberActiveAgent('local');
    notify('saved @local · ' + saved.model);
  }
  async function computeSpec(model, initial) {
    const hashes = ['graph_root', 'model_root', 'program_root', 'executor_root', 'expected_validator_set_hash'];
    const fields = model ? { label: ['display name', optional] } : {};
    Object.assign(fields, { circle_id: 'root circle ID', method_name: 'method' });
    for (const key of hashes) fields[key] = key + ' · trusted 64-character lowercase hex';
    Object.assign(fields, { unit_price: 'decimal integer', fee_cap: 'decimal integer' });
    if (!model) fields.params_json = 'JSON array or object';
    const params_json = JSON.stringify(initial ? [initial] : []);
    const defaults = { ...DEFAULT_COMPUTE_LIMITS, method_name: 'infer', ...app.computeModel, params_json };
    const data = await askForm(model ? 'model' : 'compute', fields, defaults);
    if (!/^[a-f0-9]{64}$/.test(data.expected_validator_set_hash)) invalid('trusted validator set hash required');
    return validateComputeSpec(data);
  }
  const review = prepared => {
    if (!/^[a-f0-9]{64}$/.test(prepared.expected_validator_set_hash)) invalid('trusted validator set hash required');
    const { chain, address } = client.primaryOctraWalletMeta();
    return ui.wallet.review({ kind: 'compute', wallet: 'octra', chain, address, prepared });
  };
  const runComputePrompt = liveGuard(async prompt => {
    if (!app.computeModel) return info('private onchain models coming soon', 'configure devnet preview in /model onchain');
    const params_json = buildModelPromptParams(prompt, app.computeModel.params_template || '');
    chat('onchain');
    return review(validateComputeSpec({ ...app.computeModel, params_json }));
  });
  const computeForm = liveGuard(async initial =>
    initial && app.computeModel ? runComputePrompt(initial) : review(await computeSpec(false, initial))
  );
  const cronMenu = liveGuard(async (rest = '') => {
    const workspaceId = client?.workspaceId || client?.circleId || '';
    const [list, options] = [app.routines || [], { cliPath: ui.cloudCliPath, workspaceId }];
    const runner = (app.runnerStatus = jobs.checkLocalRunnerStatus(list, options));
    const choices = labels({ template: 'from template', custom: 'new routine' });
    for (const job of list) choices.push(opt('job:' + job.id, job.name, job.schedule));
    if (list.length) choices.push(opt('install', 'install local crontab'));
    const [direct, target] = [rest.startsWith('run '), rest.slice(4).trim()];
    const choice = direct ? '' : await pick('routines', choices, runner.label + ' · ' + runner.detail);
    if (choice === 'install') {
      const preview = list.filter(j => j.enabled).map(j => [j.name, jobs.formatCrontabLine(j, options)]);
      if (!(await confirm('install local crontab', preview, 'install', 'runs while this device is awake', { review: true })))
        return;
      const r = jobs.installLocalCrontab(list, options);
      app.runnerStatus = jobs.checkLocalRunnerStatus(list, options);
      return notify('installed ' + r.installed + ' routines');
    }
    let record, selected, action;
    if (['template', 'custom'].includes(choice)) {
      const templates = jobs.ROUTINE_TEMPLATES.map(t => opt(t, t.name, t.schedule));
      const tpl = choice === 'template' ? await pick('routine template', templates) : {};
      const fields = { name: 'routine name', schedule: 'five cron fields', task: ['prompt', { multiline: true }] };
      const fieldsIn = await askForm('routine', fields, { schedule: '*/15 * * * *', ...tpl });
      const agents = providers().filter(x => x.value !== 'onchain');
      const agent = await pick('choose agent', agents);
      record = jobs.createRoutineRecord({ ...fieldsIn, agent });
      const dest = client?.workspaceMode === 'local' ? 'workspace' : 'circle';
      if (!(await confirm('save routine to ' + dest, rows({ ...fieldsIn, agent }), 'save'))) return;
    } else {
      selected = list.find(j =>
        direct ? j.id === target || j.name.toLowerCase() === target.toLowerCase() : 'job:' + j.id === choice
      );
      if (!selected) invalid('routine not found');
      const { name, enabled, task, schedule } = selected;
      const toggle = enabled ? 'pause' : 'resume';
      const opts = labels({ run: enabled && 'run now', guide: 'export guide', toggle, delete: 'delete' });
      action = direct ? 'run' : await pick(name, opts, schedule + ' · @' + selected.agent + ' · ' + task);
      if (action === 'guide')
        return info(
          name,
          jobs.buildCloudRoutineGuide(selected, { circleId: client.circleId, workspaceId, network: app.network })
        );
      if (action === 'delete' && !(await confirm('delete routine', rows({ name, schedule }), 'delete'))) return;
    }
    const { routines, rev } = await jobs.loadRoutines(client);
    app.routines = routines;
    const next = routines.slice();
    if (record) next.push(record);
    else {
      const i = next.findIndex(j => j.id === selected.id),
        job = next[i];
      if (!jobs.sameRoutine(job, selected)) return notify('routine changed · review it in /cron', true);
      if (action === 'run') {
        if (!job.enabled) return notify(job.name + ' is paused');
        return ui.runAgent(job.agent, '[routine: ' + job.name + '] ' + job.task, null, { routine: job });
      }
      if (job.enabled !== selected.enabled) return notify('routine changed · review it in /cron', true);
      if (action === 'delete') next.splice(i, 1);
      else next[i] = { ...job, enabled: !job.enabled };
    }
    await jobs.saveRoutines(client, next, rev, ui.owner);
    app.routines = next;
    return ui.saved('saved routines');
  });
  return { agentMenu, addCustomAgent, localMenu, computeModelMenu, modelMenu, computeForm, runComputePrompt, cronMenu };
}
