import { AGENT_IDS, connectAgent, launchAgent, resolveAgentId, unwireAgentIntegration } from './agents.mjs';
import { buildModelPromptParams, DEFAULT_COMPUTE_LIMITS, validateComputeSpec } from './compute.mjs';
import { isLocalOnlyContext, isLocalOnlyHandoff, LOCAL_ONLY_TAG } from './client.mjs';
import { normalizeSlotName } from './crypto.mjs';
import { findWallet, guidedSend } from './intents.mjs';
import { isLoopbackUrl, normalizeLocalBaseUrl, probeLocalRuntimes, runLocalModelTurn, validateLocalModelConfig } from './local-model.mjs';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.mjs';
import { loadLocalConfig, saveActiveAgent, saveLocalConfig, sessionCall, updateWorkspaceVault } from './session.mjs';
import { agentName, agentState, connected, current, handle, openWork, readyAgents, reviewFields, sections } from './workspace.mjs';
import { createData } from './workspace-data.mjs';
import { walletActions } from './actions-wallet.mjs';

const opt = (value, label, hint = '', danger = false) => ({ value, label, hint, danger });
const agents = () => [opt('local', 'local model', '@local'), ...AGENT_IDS.map(id => opt(id, agentName(id), '@' + handle(id)))];
const guidance = [
  ['tab', 'next section, shift+tab goes back'],
  ['1 to 7', sections.join(', ')],
  ['up/down', 'switch agents before typing or recall earlier messages'],
  ['left/right', 'switch on an empty prompt. Use alt or shift + up/down with a draft.'],
  ['/send', 'guided transfer with recipient (.eth, .sol, address) and amount suggestions'],
  ['/receive', 'show a receiving address and network'],
  ['/history', 'view onchain transaction history for any wallet'],
  ['/local', 'find a model or manage the @local endpoint'],
  ['ctrl+k', 'find a command or workspace item'],
  ['enter', 'open actions for the current item'],
  ['a', 'open the first pending request for this agent or wallet'],
  ['n', 'create in the current section'],
  ['r', 'refresh the workspace'], ['ctrl+j', 'new line in a note or message'], ['pgup/dn', 'scroll details or activity'],
  ['esc', 'go home, clear draft, jump to latest chat or toggle overview'],
  ['/', 'browse Octra commands and complete with tab'],
  ['@local / @codex', 'switch active chat recipient (optional prompt)'],
  ['/balances', 'check all wallet balances'],
  ['/secret', 'use a masked field for a secret'],
  ['/compute', 'run an onchain Resource Compute job'],
  ['/model', 'configure an onchain Resource Compute model'],
  ['/lock', 'lock the agent session and quit'],
  ['ctrl+c', 'exit without locking the agent session']
];

export function createActions(app, ui) {
  const { ask, pick, confirm, info, feed, notify, open, client, cloudCliPath, busy, subprocess, quit } = ui;
  const data = createData(app, ui);
  const { refresh, poll } = data;
  const owner = client?.handle || 'owner';
  const previewOnly = title => info('offline preview / ' + title,
    'This action needs a live workspace. Run octra to create or unlock one. No changes were made.');
  const wallet = walletActions(app, { ...ui, ...data, previewOnly });

  async function writeNote(note, old = null, archive = false) {
    if (app.demo) {
      if (archive) app.memory = app.memory.filter(n => n !== old);
      else if (old) Object.assign(old, note, { rev: old.rev + 1 });
      else app.memory.unshift({ ...note, rev: 1 });
    } else {
      busy('saving encrypted note');
      await client.putContext({
        slot: note.slot, title: note.title, body: note.body, tags: note.tags || [],
        pin: note.pinned, archive, expectedRev: old?.rev ?? 0, agent: owner
      });
      await refresh(false, false);
    }
    open('memory', archive ? null : note.slot);
    notify((archive ? 'archived ' : 'saved ') + note.slot);
  }
  async function noteForm(old) {
    const slot = old?.slot || normalizeSlotName(await ask('new note / slot', 'for example projects/app', {
      description: 'Use a short path. Names are lowercase with dashes for spaces.'
    }));
    const title = await ask('note / title', slot, { value: old?.title || '', optional: true }) || slot;
    const body = await ask('note / content', 'write or paste text', { value: old?.body || '', multiline: true, exact: true });
    const wasLocalOnly = isLocalOnlyContext(old);
    const scope = await pick('note visibility', [
      opt('shared', 'shared with connected agents', 'available to local and cloud agents'),
      opt('local-only', 'local-only', 'available to you and @local')
    ], slot, wasLocalOnly ? 1 : 0);
    const pinned = await pick('save note', [
      opt(false, 'save to memory', 'order by last update'), opt(true, 'save and pin', 'keep at the top')
    ], slot, old?.pinned ? 1 : 0);
    const baseTags = (old?.tags || []).filter(t => String(t).toLowerCase() !== LOCAL_ONLY_TAG);
    const tags = scope === 'local-only' ? [...baseTags, LOCAL_ONLY_TAG] : baseTags;
    return writeNote({ ...old, slot, title, body, tags, pinned }, old);
  }
  async function noteMenu(o) {
    const choice = await pick(o.title || o.slot, [
      opt('edit', 'edit note'), opt('handoff', 'attach to a new handoff'), opt('pin', o.pinned ? 'unpin' : 'pin to top'),
      opt('raw', 'view encrypted record'), opt('archive', 'archive note', '', true)
    ], o.slot);
    if (choice === 'edit') return noteForm(o);
    if (choice === 'handoff') return handoffForm('', o.slot);
    if (choice === 'pin') return writeNote({ ...o, pinned: !o.pinned }, o);
    if (choice === 'raw') {
      if (app.demo) return previewOnly('encrypted record');
      busy('reading encrypted record');
      return info('encrypted record', JSON.stringify(await client.getRawContext(o.cid), null, 2));
    }
    if (choice === 'archive' && await confirm('archive note', [['slot', o.slot]], 'archive')) return writeNote(o, o, true);
  }

  async function createHandoff({ toAgent, title, summary, ctxSlot, priority, isPrivate = false }) {
    let hid;
    const priv = Boolean(isPrivate || toAgent === 'local');
    if (app.demo) {
      hid = Math.max(0, ...app.handoffs.map(o => o.hid)) + 1;
      app.handoffs.unshift({ hid, from_agent: owner, to_agent: toAgent, title, summary,
        priority, ctx_slots: ctxSlot ? [ctxSlot] : [], private: priv, status: 'open' });
    } else {
      busy('saving encrypted handoff');
      ({ hid } = await client.createHandoff({ fromAgent: owner, toAgent, title, summary, ctxSlot, priority, isPrivate: priv }));
      await refresh(false, false);
    }
    open('handoffs', hid);
    notify('handoff #' + hid + ' for ' + agentName(toAgent));
  }
  async function handoffForm(agent = '', slot = '') {
    const attached = slot ? app.memory.find(note => note.slot === slot) : null;
    let toAgent = isLocalOnlyContext(attached) ? 'local' : agent;
    toAgent ||= await pick('new handoff / assign to', [opt('any', 'any agent'), ...agents()]);
    const title = await ask('handoff / task for ' + agentName(toAgent), 'what needs doing?');
    const summary = await ask('handoff / instructions', 'optional context and next steps', { optional: true, multiline: true });
    const notes = app.memory.filter(o => !o.locked && (toAgent === 'local' || toAgent === 'any' || !isLocalOnlyContext(o)));
    const ctxSlot = slot || (notes.length ? await pick('handoff / attach a note', [
      opt('', 'continue without a note'), ...notes.map(o => opt(o.slot, o.title || o.slot, isLocalOnlyContext(o) ? 'local-only / ' + o.slot : o.slot))
    ]) : '');
    const priority = await pick('handoff / priority', ['normal', 'high', 'urgent', 'low'].map(p => opt(p, p)));
    const linked = notes.find(o => o.slot === ctxSlot);
    if (isLocalOnlyContext(linked)) toAgent = 'local';
    if (toAgent === 'any') {
      const visibility = await pick('handoff visibility', [
        opt('shared', 'shared', 'available to any connected agent'),
        opt('local', 'local-only', 'assign to @local')
      ]);
      if (visibility === 'local') toAgent = 'local';
    }
    const isPrivate = toAgent === 'local';
    if (await confirm('review handoff', [['to', agentName(toAgent)], ['task', title], ['instructions', summary],
      ['memory', ctxSlot], ['visibility', isPrivate ? 'local-only' : 'shared'], ['priority', priority]], 'create')) {
      return createHandoff({ toAgent, title, summary, ctxSlot, priority, isPrivate });
    }
  }
  async function handoffMenu(o) {
    const active = ['open', 'claimed'].includes(o.status);
    const choice = await pick('handoff #' + o.hid, [
      active && opt('run', 'launch an agent', 'open with task context'),
      o.ctx_slots?.length && opt('memory', 'open linked memory'),
      (o.status === 'open' || o.lease_expired) && opt('claim', 'claim for yourself', 'lease for 300 epochs'),
      active && opt('note', 'add a note'), active && opt('done', 'mark done'),
      o.status === 'claimed' && opt('release', 'release to the queue')
    ], o.title);
    if (choice === 'memory') {
      const slot = o.ctx_slots.length === 1 ? o.ctx_slots[0] : await pick('linked memory', o.ctx_slots.map(s => opt(s, s)));
      if (!app.memory.some(n => n.slot === slot)) throw new Error('linked note unavailable');
      return open('memory', slot);
    }
    if (choice === 'run') {
      const choices = isLocalOnlyHandoff(o) ? [opt('local', 'local model', '@local')] : agents();
      const ids = choices.map(c => c.value);
      const id = await pick('run handoff #' + o.hid, choices, o.title, Math.max(0, ids.indexOf(o.to_agent)));
      if (id === 'local') return runLocalPrompt('Work on handoff #' + o.hid + ': ' + o.title, o);
      return runAgent(id, '', o);
    }
    if (app.demo) return previewOnly('handoff actions');
    if (choice === 'note') {
      const body = await ask('add a note', 'progress or context', { multiline: true });
      busy('adding note');
      await client.addHandoffNote(o.hid, { agent: owner, body });
    } else {
      const summary = choice === 'done' ? await ask('mark done', 'summary of the result') : '';
      if (!await confirm('update handoff #' + o.hid, [['task', o.title], ['summary', summary]], choice)) return;
      busy('updating handoff');
      if (choice === 'claim') await client.claimHandoff(o.hid, { lease: 300, agent: owner });
      else await client.updateHandoffStatus(o.hid, choice, { agent: owner, summary });
    }
    await refresh(false, false);
    notify('updated handoff #' + o.hid);
  }

  function rememberActiveAgent(id) {
    app.activeAgent = id;
    if (!app.demo && client?.circleId) saveActiveAgent(client.circleId, id);
  }

  function setDefault(id) {
    if (id === 'local') {
      if (!app.localModel) throw new Error('configure a local model with /local first');
      rememberActiveAgent('local');
      notify('chatting with local (' + (app.localModel.label || app.localModel.model) + ')');
      return;
    }
    if (id === 'onchain') {
      rememberActiveAgent('onchain');
      notify(app.computeModel ? 'chatting with octra compute' : 'default set to octra compute (configure with /model)');
      return;
    }
    const a = app.agents.find(x => x.id === id);
    if (!a?.authenticated) throw new Error('sign in to ' + agentName(id) + ' in agents first');
    rememberActiveAgent(id);
    notify('chatting with ' + agentName(id));
  }

  function cycleAgent(step = 1) {
    const list = readyAgents(app);
    if (!list.length) {
      notify('open 6 agents or set up a model with /local', true);
      return false;
    }
    if (list.length === 1) {
      if (app.activeAgent !== list[0]) setDefault(list[0]);
      return false;
    }
    const cur = list.indexOf(app.activeAgent);
    const next = list[(cur < 0 ? 0 : cur + step + list.length) % list.length];
    rememberActiveAgent(next);
    const label = next === 'local' && app.localModel
      ? 'local (' + (app.localModel.label || app.localModel.model) + ')'
      : agentName(next);
    notify('chatting with ' + label);
    return true;
  }

  async function stopPrompt(id) {
    const run = app.runs.get(id);
    if (!run) return notify('prompt finished');
    if (!await confirm('stop ' + agentName(id), [], 'stop prompt', 'Completed actions will remain in the workspace.')) return;
    if (app.runs.get(id) !== run) return notify('prompt finished');
    app.runs.delete(id);
    run.abort();
    notify('stopped ' + agentName(id));
  }

  async function localMenu() {
    const cur = app.localModel;
    const running = app.runs.has('local');
    const place = cur && (isLoopbackUrl(cur.url) ? 'on this machine' : 'remote endpoint');
    const choice = await pick('local model', [
      running && opt('stop', 'stop current prompt', 'keep completed actions', true),
      cur && opt('default', 'chat with @local', cur.label || cur.model),
      cur && opt('view', 'model details', place),
      !running && opt('detect', 'find models on this machine', 'Ollama, LM Studio, llama.cpp or MLX'),
      !running && opt('set', cur ? 'edit model settings' : 'set up manually', 'endpoint, model and tools'),
      !running && cur && opt('clear', 'remove model', 'clear these settings', true)
    ], cur
      ? `${cur.label || cur.model} @ ${cur.url}`
      : 'Start a model on this machine, then select it here. You can also enter a compatible endpoint.');
    if (choice === 'stop') return stopPrompt('local');
    if (choice === 'view') {
      return info('local model / ' + place, 'The selected endpoint receives your prompts and any notes and handoffs included in the request.', [
        ['model', cur.model],
        ['label', cur.label],
        ['endpoint', cur.url],
        ['token secret', cur.token_secret || '(none)'],
        ['tool rounds', String(cur.max_tool_rounds ?? 8)]
      ]);
    }
    if (choice === 'default') { open('home'); return setDefault('local'); }
    if (app.demo) return previewOnly('local model');
    if (choice === 'clear') {
      if (!await confirm('clear local model', [['model', cur.model], ['endpoint', cur.url]], 'clear')) return;
      const cfg = loadLocalConfig();
      delete cfg.local_model;
      saveLocalConfig(cfg);
      app.localModel = null;
      if (app.activeAgent === 'local') rememberActiveAgent('');
      notify('cleared local model');
      return;
    }
    if (choice === 'detect') {
      busy('probing local runtimes on 127.0.0.1');
      const found = await probeLocalRuntimes();
      busy('');
      if (!found.length) {
        return info('no local runtime detected',
          'Start Ollama, LM Studio, or llama-server on 127.0.0.1 first, then re-run /local.\n\nQuick start on macOS:\n  brew install ollama\n  ollama pull qwen3:8b\n  ollama serve');
      }
      const choices = [];
      for (const r of found) {
        for (const m of r.models) choices.push(opt({ url: r.url, model: m, label: m }, m, r.runtime + ' / ' + r.url));
      }
      const picked = await pick('detected local models', choices, 'Choose a model to connect as @local');
      const saved = validateLocalModelConfig({ ...picked, max_tool_rounds: cur?.max_tool_rounds });
      const cfg = loadLocalConfig();
      saveLocalConfig({ ...cfg, local_model: saved });
      app.localModel = saved;
      rememberActiveAgent('local');
      notify('connected @local (' + saved.model + ')');
      return;
    }
    const url = await ask('local / endpoint URL', 'http://127.0.0.1:11434/v1', { value: cur?.url || 'http://127.0.0.1:11434/v1' });
    const model = await ask('local / model name', 'for example qwen3:8b or gemma3:4b', { value: cur?.model || '' });
    const label = await ask('local / short label', 'optional display label', { value: cur?.label || model, optional: true });
    const sameEndpoint = cur?.url === normalizeLocalBaseUrl(url);
    const tokenSecret = await ask('local / token secret name', 'optional vault entry, leave blank for Ollama', {
      value: sameEndpoint ? cur?.token_secret || '' : '', optional: true
    });
    const rounds = await ask('local / tool rounds', '0 for chat only, up to 16 for tools', {
      value: String(cur?.max_tool_rounds ?? 8),
      validate: s => /^(?:[0-9]|1[0-6])$/.test(s) ? '' : 'enter a whole number from 0 to 16'
    });
    const saved = validateLocalModelConfig({
      url, model, label, token_secret: tokenSecret, max_tool_rounds: rounds,
      allow_insecure: sameEndpoint && cur?.allow_insecure
    });
    if (!isLoopbackUrl(saved.url) && !await confirm('use remote model', [
      ['endpoint', saved.url], ['model', saved.model], ['tool rounds', String(saved.max_tool_rounds)]
    ], 'use endpoint', 'This endpoint will receive your prompts and included Circle context, including local-only notes and handoffs.')) return;
    const cfg = loadLocalConfig();
    saveLocalConfig({ ...cfg, local_model: saved });
    app.localModel = saved;
    rememberActiveAgent('local');
    notify('saved @local (' + saved.model + ')');
  }

  async function runLocalPrompt(promptText, handoff = null) {
    if (app.demo) return previewOnly('local model');
    if (!app.localModel) {
      if (!handoff) ui.restoreInput?.('@local ' + promptText);
      return localMenu();
    }
    if (app.runs.has('local')) throw new Error('local model is working. Wait for its reply or stop it.');
    rememberActiveAgent('local');
    const knownIds = new Set(app.approvals.map(p => p.id));
    open('home');
    const recentChat = app.feed.slice(-20);
    feed('you / local', promptText);
    const controller = new AbortController();
    app.runs.set('local', controller);
    const { signal } = controller;
    const runner = ui.runLocal || runLocalModelTurn;
    runner({
      config: app.localModel,
      client,
      prompt: promptText,
      recentChat,
      handoff,
      signal
    }).then(res => {
      if (signal.aborted) return;
      feed(res.code ? 'error' : 'local', res.stdout || res.stderr || 'no reply');
      if (app.tab !== 'home') notify('local replied on home');
    }).catch(err => {
      if (!signal.aborted) feed('error', err.message || err);
    }).finally(() => {
      if (app.runs.get('local') === controller) app.runs.delete('local');
      if (!signal.aborted) {
        ui.draw();
        poll().then(() => {
          const created = app.approvals.find(p => p.status === 'pending' && !knownIds.has(p.id));
          if (created && !app.dialog && !app.input.text && app.tab === 'home') {
            wallet.review(created, 'review').catch(err => {
              if (err?.message && !/cancel/i.test(err.message)) notify(err.message, true);
            });
          } else if (created) {
            notify('request #' + created.id + ' ready for confirmation (press enter or 7)');
          }
        }).catch(() => {});
        refresh(false, false).catch(err => notify(err.message, true));
      }
    });
  }

  async function modelMenu() {
    const cur = app.computeModel;
    const choice = await pick('onchain compute model', [
      cur && opt('view', 'view configured model', cur.label || cur.circle_id.slice(0, 14)),
      opt('set', cur ? 'update model Circle' : 'configure model Circle', 'set root Circle and 4 roots'),
      cur && opt('default', 'chat with @onchain', 'review each compute quote'),
      cur && opt('clear', 'remove compute model', 'clear the compute settings', true)
    ], cur ? (cur.label || cur.circle_id) : 'No Resource Compute model Circle configured yet.');
    if (choice === 'view') {
      return info('onchain compute model', '', [
        ['label', cur.label],
        ['circle', cur.circle_id],
        ['method', cur.method_name],
        ['graph root', cur.graph_root],
        ['model root', cur.model_root],
        ['program root', cur.program_root],
        ['executor root', cur.executor_root],
        ['unit price', cur.unit_price],
        ['fee cap', cur.fee_cap],
        ['template', cur.params_template]
      ]);
    }
    if (choice === 'default') { open('home'); return setDefault('onchain'); }
    if (app.demo) return previewOnly('onchain compute model');
    if (choice === 'clear') {
      if (!await confirm('clear compute model', [['circle', cur.circle_id]], 'clear')) return;
      const cfg = loadLocalConfig();
      delete cfg.compute_model;
      saveLocalConfig(cfg);
      app.computeModel = null;
      if (app.activeAgent === 'onchain') rememberActiveAgent('');
      notify('cleared onchain compute model');
      return;
    }
    const label = await ask('model / label', 'for example qwen3-0.6b', { value: cur?.label || '', optional: true });
    const circleId = await ask('model / root Circle ID', 'oct...', { value: cur?.circle_id || '' });
    const methodName = await ask('model / method name', 'for example generate or infer', { value: cur?.method_name || 'infer' });
    const graphRoot = await ask('model / graph_root', '64-char lowercase hex', { value: cur?.graph_root || '' });
    const modelRoot = await ask('model / model_root', '64-char lowercase hex', { value: cur?.model_root || '' });
    const programRoot = await ask('model / program_root', '64-char lowercase hex', { value: cur?.program_root || '' });
    const executorRoot = await ask('model / executor_root', '64-char lowercase hex', { value: cur?.executor_root || '' });
    const unitPrice = await ask('model / unit_price', 'decimal integer', { value: String(cur?.unit_price || DEFAULT_COMPUTE_LIMITS.unit_price) });
    const feeCap = await ask('model / fee_cap', 'decimal integer', { value: String(cur?.fee_cap || DEFAULT_COMPUTE_LIMITS.fee_cap) });
    const template = await ask('model / params template', 'leave blank for ["<prompt>"] or use {{prompt}}', { value: cur?.params_template || '', optional: true });
    const spec = validateComputeSpec({
      label, circle_id: circleId, method_name: methodName,
      graph_root: graphRoot, model_root: modelRoot, program_root: programRoot, executor_root: executorRoot,
      unit_price: unitPrice, fee_cap: feeCap
    });
    if (template) buildModelPromptParams('test', template);
    const saved = { ...spec, params_template: template };
    const cfg = loadLocalConfig();
    saveLocalConfig({ ...cfg, compute_model: saved });
    app.computeModel = saved;
    notify('saved onchain compute model');
  }

  async function runComputePrompt(promptText) {
    if (app.demo) return previewOnly('octra compute');
    if (!app.computeModel) {
      return info(
        'onchain compute model',
        'No Resource Compute model Circle is configured yet. Run /model or "octra model set --circle <oct...> --method <m> --graph-root <hex> --model-root <hex> --program-root <hex> --executor-root <hex>", or connect an agent in /agents.'
      );
    }
    const paramsJson = buildModelPromptParams(promptText, app.computeModel.params_template || '');
    const spec = validateComputeSpec({ ...app.computeModel, params_json: paramsJson });
    const pm = client.primaryOctraWalletMeta();
    const proposal = { kind: 'compute', agent: owner, wallet: 'octra', chain: pm.chain, address: pm.address, prepared: spec };
    if (!await confirm('review compute quote', reviewFields(proposal), 'sign quote and run',
      'Signs a metered Resource Compute quote (up to fee_cap) and verifies the validator quorum certificate.')) {
      return;
    }
    rememberActiveAgent('onchain');
    open('home');
    feed('you / octra compute', promptText);
    busy('submitting Resource Compute intent');
    const res = await client.executeResourceCompute(spec, {
      onStatus: s => s?.detail && busy(s.detail)
    });
    const footer = `[verified quorum ${res.certificate.signer_count}/${res.certificate.selected_count} | quote used ${res.quote.used}/${res.quote.fee_cap}]`;
    feed('octra compute', (res.text || res.output_json) + '\n' + footer);
    notify('compute certificate verified');
  }

  async function computeForm(initialPrompt = '') {
    if (app.demo) return previewOnly('Resource Compute');
    if (initialPrompt && app.computeModel) return runComputePrompt(initialPrompt);
    const cur = app.computeModel;
    const circleId = await ask('compute / Circle ID', 'oct...', { value: cur?.circle_id || '' });
    const methodName = await ask('compute / method name', 'method name', { value: cur?.method_name || 'infer' });
    const rawParams = await ask('compute / params JSON', 'JSON array or object', {
      value: initialPrompt ? JSON.stringify([initialPrompt]) : '[]'
    });
    JSON.parse(rawParams);
    const graphRoot = await ask('compute / graph_root', '64-char lowercase hex', { value: cur?.graph_root || '' });
    const modelRoot = await ask('compute / model_root', '64-char lowercase hex', { value: cur?.model_root || '' });
    const programRoot = await ask('compute / program_root', '64-char lowercase hex', { value: cur?.program_root || '' });
    const executorRoot = await ask('compute / executor_root', '64-char lowercase hex', { value: cur?.executor_root || '' });
    const unitPrice = await ask('compute / unit_price', 'decimal integer', { value: String(cur?.unit_price || DEFAULT_COMPUTE_LIMITS.unit_price) });
    const feeCap = await ask('compute / fee_cap', 'decimal integer', { value: String(cur?.fee_cap || DEFAULT_COMPUTE_LIMITS.fee_cap) });
    const spec = validateComputeSpec({
      circle_id: circleId, method_name: methodName, params_json: rawParams,
      graph_root: graphRoot, model_root: modelRoot, program_root: programRoot, executor_root: executorRoot,
      unit_price: unitPrice, fee_cap: feeCap
    });
    const pm = client.primaryOctraWalletMeta();
    return wallet.review({ kind: 'compute', wallet: 'octra', chain: pm.chain, address: pm.address, prepared: spec });
  }
  async function runAgent(id, prompt = '', handoff = null) {
    const target = app.agents.find(a => a.id === id);
    if (!target) throw new Error('choose an agent in /agents');
    if (app.demo) return previewOnly(agentName(id));
    if (!target.authenticated) { open('agents', id); notify(agentState(target), true); return; }
    const claim = handoff?.status === 'open' || handoff?.lease_expired;
    if (claim && !await confirm('launch ' + agentName(id), [['handoff', handoff.title]], 'claim and launch')) return;
    const args = {
      client, cloudCliPath, prompt, printMode: !!prompt,
      handoffId: handoff?.hid, claim: Boolean(claim),
      recentChat: app.feed.slice(-20)
    };
    if (app.runs.has(id)) throw new Error(agentName(id) + ' is working. Stop the prompt in agents or wait for a reply.');
    rememberActiveAgent(id);
    if (prompt) {
      const knownIds = new Set(app.approvals.map(p => p.id));
      open('home');
      feed('you / ' + agentName(id), prompt);
      const controller = new AbortController();
      app.runs.set(id, controller);
      const { signal } = controller;
      const launch = ui.launch || launchAgent;
      launch(id, { ...args, signal }).then(res => {
        if (signal.aborted) return;
        feed(res.code ? 'error' : agentName(id), res.stdout || res.stderr || 'no reply');
        if (app.tab !== 'home') notify(agentName(id) + ' replied on home');
      }).catch(err => {
        if (!signal.aborted) feed('error', err.message || err);
      }).finally(() => {
        if (app.runs.get(id) === controller) app.runs.delete(id);
        if (!signal.aborted) {
          ui.draw();
          poll().then(() => {
            const created = app.approvals.find(p => p.status === 'pending' && !knownIds.has(p.id));
            if (created && !app.dialog && !app.input.text && app.tab === 'home') {
              wallet.review(created, 'review').catch(err => {
                if (err?.message && !/cancel/i.test(err.message)) notify(err.message, true);
              });
            } else if (created) {
              notify('request #' + created.id + ' ready for confirmation (press enter or 7)');
            }
          }).catch(() => {});
          refresh(false, false).catch(err => notify(err.message, true));
        }
      });
      return;
    }
    const res = await subprocess(() => launchAgent(id, args));
    if (res.code) notify(agentName(id) + ' exited with code ' + res.code, true);
    await refresh(false, false);
  }

  async function agentMenu(a) {
    if (a.id === 'local') return localMenu();
    if (a.id === 'onchain') return modelMenu();
    if (a.checking) return notify('still checking this agent');
    const assigned = openWork(app).filter(h => !isLocalOnlyHandoff(h) && (h.to_agent === a.id || h.to_agent === 'any'));
    const label = agentName(a.id);
    const choice = await pick(label, [
      app.runs.has(a.id) && opt('stop', 'stop current prompt', 'cancel local process', true),
      !app.runs.has(a.id) && a.authenticated && opt('prompt', 'send one prompt', '@' + handle(a.id)),
      a.authenticated && opt('launch', 'launch session', 'share Circle context'),
      a.authenticated && opt('default', 'use for chat', 'remember for this Circle'),
      assigned.length && a.authenticated && opt('work', 'run an open handoff', String(assigned.length)),
      opt('assign', 'create a handoff', 'assign to ' + label),
      a.installed && opt('connect', connected(a) ? 'reconnect' : 'connect', a.id === 'kimi' ? 'skill + CLI' : 'MCP'),
      !a.installed && opt('setup', 'how to connect'),
      a.wired && opt('disconnect', 'disconnect', 'remove integration', true)
    ], agentState(a));
    if (choice === 'stop') return stopPrompt(a.id);
    if (choice === 'prompt') { const prompt = await ask('ask ' + label, 'send a prompt with Circle context'); return runAgent(a.id, prompt); }
    if (choice === 'default') { open('home'); return setDefault(a.id); }
    if (choice === 'launch') return runAgent(a.id);
    if (choice === 'assign') return handoffForm(a.id);
    if (choice === 'work') {
      const h = await pick('open work / ' + label, assigned.map(h => opt(h, h.title, '#' + h.hid)));
      return runAgent(a.id, '', h);
    }
    if (choice === 'setup') return info('connect ' + label, 'Install the ' + label + ' CLI, then run octra connect ' + handle(a.id) + '.');
    if (app.demo) return previewOnly(label);
    if (choice === 'connect') {
      const res = await subprocess(() => connectAgent(a.id, { cloudCliPath }));
      if (!res.ok) throw new Error(res.error);
    } else {
      if (!await confirm('disconnect ' + label, [], 'disconnect', 'Remove the Octra integration on this machine?')) return;
      unwireAgentIntegration(a.id);
    }
    await refresh(false, true);
    const now = app.agents.find(x => x.id === a.id);
    if (now) notify(label + ' / ' + agentState(now));
  }

  async function lock() {
    if (!app.demo) {
      await poll();
      if (app.session) await sessionCall('lock', { session_id: app.session.session_id });
      else if (/another workspace/i.test(app.errors.approvals || '')) throw new Error(app.errors.approvals);
    }
    quit();
  }
  async function settings() {
    const item = await pick('workspace settings', [
      opt('members', 'Circle members'), opt('withdraw', 'send from primary wallet', 'OCT'),
      opt('password', 'change workspace password'), opt('rotate', 'rotate workspace key', 'optionally revoke a member', true),
      opt('lock', 'lock session and quit', '', true)
    ], app.status?.circle_id);
    if (app.demo) return previewOnly('settings');
    if (item === 'lock') return lock();
    if (item === 'members') {
      const { members } = await client.listAllMembers();
      return info('Circle members', '', members.map(m => [m.allowed ? m.role || 'member' : 'revoked', m.addr]));
    }
    if (item === 'withdraw') return wallet.send(app.wallets.find(w => w.is_primary));
    if (item === 'password') {
      const pw = await ask('new workspace password', 'at least 12 characters', { mask: true, validate: s => s.length < 12 ? 'use at least 12 characters' : '' });
      if (pw !== await ask('repeat password', 'input is hidden', { mask: true })) throw new Error('passwords do not match');
      busy('updating workspace password');
      const res = await client.changePassword(pw);
      if (res?.vault_v2) updateWorkspaceVault(client.circleId, res.vault_v2);
      notify('workspace password changed');
    } else {
      const address = await ask('rotate workspace key', 'optional address to revoke', { optional: true });
      if (!await confirm('rotate workspace key', [['revoke', address || 'no one']], 'rotate key')) return;
      busy('rotating workspace key');
      const res = await client.rotateKeyEpoch({ revokeAddr: address });
      await refresh(false, false);
      notify('workspace key rotated to epoch ' + res.key_epoch);
    }
  }

  async function newItem(tab) {
    if (tab === 'wallets') return wallet.addWallet();
    if (tab === 'secrets') return wallet.saveSecret();
    if (tab === 'memory') return noteForm();
    if (tab === 'handoffs') return handoffForm();
  }
  async function activate() {
    const o = current(app);
    if (!o || o.locked) return notify('this item is unavailable', true);
    if (app.tab === 'agents') return agentMenu(o);
    if (app.tab === 'wallets') return wallet.walletMenu(o);
    if (app.tab === 'secrets') return wallet.secretMenu(o);
    if (app.tab === 'approvals') return wallet.review(o);
    if (app.tab === 'memory') return noteMenu(o);
    if (app.tab === 'handoffs') {
      if (!['open', 'claimed'].includes(o.status) && !o.ctx_slots?.length) return info(o.title, o.result?.summary || o.summary || o.status);
      return handoffMenu(o);
    }
  }

  async function slash(line) {
    const [, raw, rest = ''] = line.match(/^\/(\S+)(?:\s+([\s\S]*))?$/) || [];
    const cmd = raw?.toLowerCase();
    const aliases = { vault: 'wallets', wallet: 'wallets', handoff: 'handoffs', ctx: 'memory' };
    const tab = aliases[cmd] || cmd;
    if (sections.includes(tab) && !rest) return open(tab);
    if (tab === 'wallets' && ['new', 'watch', 'import'].includes(rest)) return wallet.addWallet(rest);
    if (rest === 'new' && ['memory', 'handoffs', 'secrets'].includes(tab)) return newItem(tab);
    if (cmd === 'secret' && rest === 'env') return wallet.saveSecret(null, false, 'env');
    if (cmd === 'agent') {
      const id = rest
        ? (rest.toLowerCase() === 'onchain' ? 'onchain' : resolveAgentId(rest))
        : await pick('active agent', [
            opt('local', 'local model', app.localModel ? (app.localModel.label || app.localModel.model) : 'configure with /local'),
            ...app.agents.map(a => opt(a.id, agentName(a.id), agentState(a))),
            opt('onchain', 'octra compute', app.computeModel ? (app.computeModel.label || app.computeModel.circle_id.slice(0, 14)) : 'configure with /model')
          ]);
      if (id === 'local' && !app.localModel) return localMenu();
      if (id === 'onchain' && !app.computeModel) return modelMenu();
      return setDefault(id);
    }
    if (cmd === 'local') return rest ? runLocalPrompt(rest) : localMenu();
    if (['receive', 'fund', 'history', 'txs'].includes(cmd)) {
      const w = rest ? findWallet(app.wallets, normalizeSlotName(rest)) : null;
      if (rest && !w) throw new Error('wallet "' + rest + '" not found');
      return cmd === 'history' || cmd === 'txs' ? wallet.showHistory(w) : wallet.receive(w);
    }
    if (cmd === 'send') return wallet.send(null, false, guidedSend(rest));
    if (cmd === 'sign') {
      if (app.demo) return previewOnly('sign message');
      const m = rest.match(/^(?:(?:with|using)\s+)?([a-zA-Z0-9_./-]+)\s*:\s*([\s\S]+)$/);
      const w = m ? findWallet(app.wallets, normalizeSlotName(m[1])) : app.wallets.find(x => x.is_primary);
      if (!w || w.has_signer === false) throw new Error('choose a signing wallet from /wallets');
      const message = m ? m[2].trim() : (rest.trim() || await ask('sign with ' + w.name, 'message', { exact: true, multiline: true }));
      return wallet.review({ kind: 'sign', wallet: w.name, message, chain: w.chain, address: w.address });
    }
    if (cmd === 'approve' || cmd === 'reject') {
      const m = rest.match(/^#?(\d+)(?:\s+([\s\S]+))?$/);
      if (!m) { open('approvals'); return; }
      const p = app.approvals.find(x => x.id === Number(m[1]));
      if (!p) throw new Error('request #' + m[1] + ' not found. Open 7 approvals to see the queue.');
      open('approvals', p.id);
      return wallet.review(p, cmd === 'reject' ? 'reject' : 'review', m[2]?.trim() || 'rejected by owner');
    }
    if (cmd === 'model') return modelMenu();
    if (cmd === 'compute') return computeForm(rest);
    if (cmd === 'playbook') {
      const existing = app.memory.find(n => n.slot === AGENTS_PLAYBOOK_SLOT);
      const cfg = loadLocalConfig();
      const targetCircle = app.status?.circle_id || client?.circleId || '';
      const sameCfg = Boolean(targetCircle && cfg.circle_id === targetCircle);
      const body = buildAgentsPlaybook({
        cloudName: app.workspace || app.status?.info?.name || 'octra workspace',
        networkId: app.network || cfg.network || 'devnet',
        rpcUrl: client?.rpcUrl || cfg.rpc_url || '',
        circleId: targetCircle,
        handle: owner,
        owner: app.status?.address || client?.signer?.address || '',
        privacyClass: client?.privacyClass || (sameCfg ? cfg.privacy_class || '' : '')
      });
      const choice = await pick('agents.md playbook', [
        existing && opt('open', 'open stored agents.md', 'rev ' + existing.rev),
        opt('preview', 'preview default playbook', 'octra, explorers, handoffs, chat rules'),
        opt('sync', existing ? 'update agents.md onchain' : 'install agents.md into Circle', 'pinned for all agents')
      ], existing ? 'Pinned in memory and shared with all connected agents.' : 'Not yet stored in this Circle (agents receive built-in defaults until synced).');
      if (choice === 'open') return open('memory', AGENTS_PLAYBOOK_SLOT);
      if (choice === 'preview') return info('agents.md', body);
      if (app.demo) return previewOnly('sync agents.md');
      if (!await confirm(existing ? 'update agents.md' : 'install agents.md', [['slot', AGENTS_PLAYBOOK_SLOT], ['pinned', 'yes']], 'save')) return;
      return writeNote({
        ...existing,
        slot: AGENTS_PLAYBOOK_SLOT,
        title: 'AGENTS.md workspace playbook',
        tags: ['agents', 'playbook', 'pinned'],
        pinned: true,
        body
      }, existing);
    }
    if (cmd === 'onchain') return rest ? runComputePrompt(rest) : modelMenu();
    const id = resolveAgentId(cmd, false);
    if (AGENT_IDS.includes(id)) return runAgent(id, rest);
    if (rest) throw new Error('unexpected arguments. Open /help or choose a command with /');
    if (cmd === 'balances') return wallet.checkBalances();
    if (cmd === 'secret') return wallet.saveSecret();
    if (cmd === 'settings') return settings();
    if (cmd === 'refresh') return refresh(true);
    if (cmd === 'clear') {
      if (ui.clearFeed) ui.clearFeed();
      else { app.history = []; app.feed = []; }
      return open('home');
    }
    if (cmd === 'help') return info('octra cli / keys and commands', 'Plain prompts go straight to your active agent (including send/transfer requests). Use /send, /receive, and /local for built-in Octra actions.', guidance);
    if (cmd === 'lock') return lock();
    if (['exit', 'quit', 'q'].includes(cmd)) return quit();
    throw new Error('unknown command. Type / to browse commands');
  }
  async function submit(line) {
    if (line.startsWith('/')) return slash(line);
    if (line.startsWith('@')) {
      const [, name, prompt = ''] = line.match(/^@(\S+)(?:\s+([\s\S]+))?$/) || [];
      const low = (name || '').toLowerCase();
      if (low === 'onchain') {
        if (!prompt) return app.computeModel ? setDefault('onchain') : modelMenu();
        return runComputePrompt(prompt);
      }
      if (low === 'local' || low === 'private' || low === 'ollama') {
        if (!prompt) return app.localModel ? setDefault('local') : localMenu();
        return runLocalPrompt(prompt);
      }
      const id = resolveAgentId(name);
      if (!prompt) {
        const target = app.agents.find(a => a.id === id);
        if (!target?.authenticated) { open('agents', id); notify(target ? agentState(target) : 'choose an agent in /agents', true); return; }
        setDefault(id);
        return open('home');
      }
      return runAgent(id, prompt);
    }
    if (/\b(secret|password|private[ _-]?key|seed phrase|api[ _-]?key)\b/i.test(line)) {
      throw new Error('use /secret for private values. Nothing was sent.');
    }
    if (app.activeAgent === 'local') return runLocalPrompt(line);
    if (app.activeAgent === 'onchain') return runComputePrompt(line);
    if (!app.activeAgent) {
      if (app.localModel) return runLocalPrompt(line);
      if (app.computeModel) return runComputePrompt(line);
      open('agents');
      return notify('choose an agent here or set up a model with /local', true);
    }
    return runAgent(app.activeAgent, line);
  }
  return { ...data, activate, cycleAgent, newItem, submit };
}
