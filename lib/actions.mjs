import { AGENT_IDS, connectAgent, launchAgent, resolveAgentId, unwireAgentIntegration } from './agents.mjs';
import { buildModelPromptParams, DEFAULT_COMPUTE_LIMITS, validateComputeSpec } from './compute.mjs';
import { isLocalOnlyContext, isLocalOnlyHandoff, LOCAL_ONLY_TAG } from './client.mjs';
import { normalizeSlotName } from './crypto.mjs';
import { buildCustomAgentInitPrompt, inspectCustomAgent, loadCustomAgents, removeCustomAgent, saveCustomAgent } from './custom-agents.mjs';
import { findWallet, guidedSend } from './intents.mjs';
import { isLoopbackUrl, normalizeLocalBaseUrl, probeLocalRuntimes, runLocalModelTurn, validateLocalModelConfig } from './local-model.mjs';
import { getAgentModel, PROVIDER_MODELS, saveAgentModel, shortModelName } from './models.mjs';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.mjs';
import { buildCloudRoutineGuide, createRoutineRecord, installLocalCrontab, loadRoutines, ROUTINE_TEMPLATES, saveRoutines, validateCronExpr } from './routines.mjs';
import { loadLocalConfig, saveActiveAgent, saveLocalConfig, sessionCall, updateWorkspaceVault } from './session.mjs';
import { agentName, agentState, connected, current, handle, openWork, readyAgents, reviewFields, sections } from './workspace.mjs';
import { createData } from './workspace-data.mjs';
import { walletActions } from './actions-wallet.mjs';

const opt = (value, label, hint = '', danger = false) => ({ value, label, hint, danger });
const agents = (app) => [
  opt('local', 'local model', '@local'),
  ...AGENT_IDS.map(id => opt(id, agentName(id), '@' + handle(id))),
  ...((app?.customAgents || []).map(a => opt(a.id, a.label || a.id, '@' + a.id)))
];
const guidance = [
  ['navigation', 'tab or left/right (empty prompt) cycles tabs: ' + sections.map((s, i) => `${i + 1} ${s}`).join(', ')],
  ['1 to 7', 'jump directly to home, wallets, agents, handoffs, memory, secrets, or approvals'],
  ['up / down', 'cycle fixed agent list on overview, or browse sent prompt history'],
  ['alt/shift + up/down', 'switch active agent even while typing a draft'],
  ['esc / ctrl+k', 'esc clears draft or toggles overview/chat; ctrl+k finds anything'],
  ['enter / n / r / a', 'open item menu, create new in tab, refresh Circle, review approval'],
  ['octra wallet', '/balances, /send, /receive, /history, /sign, /approve <id>, /reject <id>'],
  ['octra privacy', '/encrypt, /decrypt, /stealth, /claim (public + encrypted balances always shown)'],
  ['shared chat', 'cloud agents share recent chat + memory + handoffs; @local stays isolated'],
  ['ctrl+g / /chat', 'preview exact chat excerpt for the next agent without losing your draft'],
  ['ctrl+n / /clear', 'start fresh shared chat context by writing a confirmed Circle boundary tx'],
  ['handoffs loop', 'open -> claimed -> done; /handoffs new can save & run immediately'],
  ['/cron', 'schedule autonomous handoff sweepers, local/VPS crontab, or cloud routines'],
  ['agents (@ only)', '@claude, @codex, @kimi, @antigravity, @local, @<custom> (no agents in /)'],
  ['/model', 'pick models across ALL providers (fast defaults) + Octra Private (coming soon)'],
  ['add your own', '3 agents -> n adds any custom CLI or OpenAI harness + self-setup prompt'],
  ['/secret / /playbook', 'masked vault secrets & compact agents.md workspace playbook'],
  ['/lock / ctrl+c', '/lock locks RAM daemon & quits; ctrl+c exits leaving daemon unlocked'],
  ['ex: wasm program', '"build a minimal rust #![no_std] wasm_v1 Octra Circle program for escrow and test it"'],
  ['ex: code + handoff', '"audit this repo for bugs and create a handoff to codex with exact fixes"'],
  ['ex: circle site', '"design a minimalist single-file web app and host it inside an Octra Circle"'],
  ['ex: cross-chain', '"check my ETH, Base, Solana, and Octra balances and propose sending 0.01 ETH to vitalik.eth"']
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

  function handoffWorkPrompt(o) {
    const slots = (o.ctx_slots || []).length ? ` Linked memory: ${o.ctx_slots.join(', ')}.` : '';
    return `Execute handoff #${o.hid}: ${o.title}.${o.summary ? ' ' + o.summary : ''}${slots} Claim it if open, complete the work, add a concise checkpoint note, and mark it done.`;
  }

  async function executeHandoffInChat(o, id) {
    const prompt = handoffWorkPrompt(o);
    if (id === 'local') return runLocalPrompt(prompt, o);
    const custom = (app.customAgents || []).find(a => a.id === id);
    if (custom?.manifest?.type === 'openai') return runCustomOpenAiPrompt(custom, prompt, o);
    return runAgent(id, prompt, o);
  }

  async function createHandoff({ toAgent, title, summary, ctxSlot, priority, isPrivate = false }) {
    let hid;
    const priv = Boolean(isPrivate || toAgent === 'local');
    let record;
    if (app.demo) {
      hid = Math.max(0, ...app.handoffs.map(o => o.hid)) + 1;
      record = { hid, from_agent: owner, to_agent: toAgent, title, summary,
        priority, ctx_slots: ctxSlot ? [ctxSlot] : [], private: priv, status: 'open' };
      app.handoffs.unshift(record);
    } else {
      busy('saving encrypted handoff');
      ({ hid } = await client.createHandoff({ fromAgent: owner, toAgent, title, summary, ctxSlot, priority, isPrivate: priv }));
      await refresh(false, false);
      record = app.handoffs.find(h => h.hid === hid) || { hid, to_agent: toAgent, title, summary, ctx_slots: ctxSlot ? [ctxSlot] : [], private: priv, status: 'open' };
    }
    open('handoffs', hid);
    notify('handoff #' + hid + ' for ' + agentName(toAgent, app.customAgents));
    return record;
  }
  async function handoffForm(agent = '', slot = '') {
    const attached = slot ? app.memory.find(note => note.slot === slot) : null;
    let toAgent = isLocalOnlyContext(attached) ? 'local' : agent;
    toAgent ||= await pick('new handoff / assign to', [opt('any', 'any agent'), ...agents(app)]);
    const title = await ask('handoff / task for ' + agentName(toAgent, app.customAgents), 'what needs doing?');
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
    const canRunNow = !app.demo && (toAgent === 'local'
      ? Boolean(app.localModel)
      : toAgent !== 'any' && Boolean(
          app.agents.find(a => a.id === toAgent && a.authenticated) ||
          (app.customAgents || []).find(a => a.id === toAgent && a.authenticated)
        ));
    const ans = await confirm(
      'review handoff',
      [['to', agentName(toAgent, app.customAgents)], ['task', title], ['instructions', summary],
        ['memory', ctxSlot], ['visibility', isPrivate ? 'local-only' : 'shared'], ['priority', priority]],
      canRunNow ? 'save and run now' : 'create',
      canRunNow ? 'Saves encrypted handoff onchain and immediately executes it with ' + agentName(toAgent, app.customAgents) + '.' : '',
      canRunNow ? { rejectLabel: 'save to queue' } : null
    );
    if (!ans) return;
    const created = await createHandoff({ toAgent, title, summary, ctxSlot, priority, isPrivate });
    if (canRunNow && ans === true && created) {
      return executeHandoffInChat(created, toAgent);
    }
  }
  async function handoffMenu(o) {
    const active = ['open', 'claimed'].includes(o.status);
    const openOrExpired = o.status === 'open' || o.lease_expired;
    const choice = await pick('handoff #' + o.hid + ' (' + o.status + ')', [
      active && opt('run_now', openOrExpired ? 'run now (claim & execute)' : 'continue in home chat',
        openOrExpired ? 'claim, execute, checkpoint, and complete' : 'resume and complete #' + o.hid),
      active && opt('launch', 'launch interactive session', 'full agent terminal with task context'),
      o.ctx_slots?.length && opt('memory', 'open linked memory'),
      openOrExpired && opt('claim', 'claim for yourself', 'lease for 300 epochs'),
      active && opt('note', 'add a checkpoint note'),
      active && opt('done', 'mark done'),
      o.status === 'claimed' && opt('release', 'release to the queue')
    ], o.title);
    if (choice === 'memory') {
      const slot = o.ctx_slots.length === 1 ? o.ctx_slots[0] : await pick('linked memory', o.ctx_slots.map(s => opt(s, s)));
      if (!app.memory.some(n => n.slot === slot)) throw new Error('linked note unavailable');
      return open('memory', slot);
    }
    if (choice === 'run_now' || choice === 'launch') {
      const choices = isLocalOnlyHandoff(o) ? [opt('local', 'local model', '@local')] : agents(app);
      const ids = choices.map(c => c.value);
      const id = await pick((choice === 'run_now' ? 'run handoff #' : 'launch session for #') + o.hid, choices, o.title, Math.max(0, ids.indexOf(o.to_agent)));
      if (choice === 'run_now') return executeHandoffInChat(o, id);
      if (id === 'local') return runLocalPrompt(handoffWorkPrompt(o), o);
      const custom = (app.customAgents || []).find(a => a.id === id);
      if (custom?.manifest?.type === 'openai') return runCustomOpenAiPrompt(custom, handoffWorkPrompt(o), o);
      return runAgent(id, '', o);
    }
    if (app.demo) return previewOnly('handoff actions');
    if (choice === 'note') {
      const body = await ask('add a checkpoint note', 'progress or context', { multiline: true });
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
      notify(app.computeModel ? 'chatting with octra private (devnet preview)' : 'octra private onchain is coming soon (configure devnet preview in /model)');
      return;
    }
    const custom = (app.customAgents || []).find(x => x.id === id);
    if (custom) {
      if (!custom.authenticated) throw new Error(custom.label + ' binary not found on PATH');
      rememberActiveAgent(id);
      notify('chatting with ' + (custom.label || id));
      return;
    }
    const a = app.agents.find(x => x.id === id);
    if (!a?.authenticated) throw new Error('sign in to ' + agentName(id) + ' in 3 agents first');
    rememberActiveAgent(id);
    notify('chatting with ' + agentName(id));
  }

  function cycleAgent(step = 1) {
    const list = readyAgents(app);
    if (!list.length) {
      notify('open 3 agents or set up a model with /local', true);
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
      : agentName(next, app.customAgents);
    notify('chatting with ' + label);
    return true;
  }

  function recordUsage(agentId, usage) {
    if (!usage || typeof usage !== 'object') return;
    const used = Number(usage.used || usage.total_tokens || (Number(usage.prompt_tokens || 0) + Number(usage.completion_tokens || 0)) || 0);
    if (used > 0) {
      app.contextUsage.set(agentId, {
        used,
        context_window: Number(usage.context_window || 0)
      });
    }
  }

  function reviewNewProposals(knownIds) {
    return poll().then(() => {
      const createdList = app.approvals.filter(p => p.status === 'pending' && !knownIds.has(p.id));
      if (!createdList.length) return;
      if (!app.dialog && !app.input.text && app.tab === 'home') {
        const first = createdList[0];
        if (createdList.length > 1) notify(createdList.length + ' requests queued; reviewing #' + first.id + ' first');
        wallet.review(first, 'review').catch(err => {
          if (err?.message && !/cancel/i.test(err.message)) notify(err.message, true);
        });
      } else {
        notify(createdList.length === 1
          ? 'request #' + createdList[0].id + ' ready for confirmation (press enter or 7)'
          : createdList.length + ' requests ready in 7 approvals');
      }
    }).catch(() => {});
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
    const gen = app.chatGen || 0;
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
      if (signal.aborted || (app.chatGen || 0) !== gen) return;
      recordUsage('local', res.usage);
      feed(res.code ? 'error' : 'local', res.stdout || res.stderr || 'no reply');
      if (app.tab !== 'home') notify('local replied on home');
    }).catch(err => {
      if (!signal.aborted && (app.chatGen || 0) === gen) feed('error', err.message || err);
    }).finally(() => {
      if (app.runs.get('local') === controller) app.runs.delete('local');
      if (!signal.aborted) {
        ui.draw();
        reviewNewProposals(knownIds);
        refresh(false, false).catch(err => notify(err.message, true));
      }
    });
  }

  async function runCustomOpenAiPrompt(custom, promptText, handoff = null) {
    if (app.demo) return previewOnly(custom.label || custom.id);
    if (app.runs.has(custom.id)) throw new Error((custom.label || custom.id) + ' is working. Wait for its reply or stop it.');
    rememberActiveAgent(custom.id);
    const knownIds = new Set(app.approvals.map(p => p.id));
    open('home');
    const recentChat = app.feed.slice(-20);
    const gen = app.chatGen || 0;
    const label = custom.label || custom.id;
    feed('you / ' + label, promptText);
    const controller = new AbortController();
    app.runs.set(custom.id, controller);
    const { signal } = controller;
    const model = getAgentModel(custom.id, { customAgents: app.customAgents });
    const runner = ui.runLocal || runLocalModelTurn;
    runner({
      config: {
        url: custom.manifest.url,
        model: model === 'default' ? (custom.manifest.default_model || 'default') : model,
        label,
        max_tool_rounds: 8
      },
      client,
      prompt: promptText,
      recentChat,
      handoff,
      callerScope: 'cloud',
      agentId: custom.id,
      signal
    }).then(res => {
      if (signal.aborted || (app.chatGen || 0) !== gen) return;
      recordUsage(custom.id, res.usage);
      feed(res.code ? 'error' : label, res.stdout || res.stderr || 'no reply');
      if (app.tab !== 'home') notify(label + ' replied on home');
    }).catch(err => {
      if (!signal.aborted && (app.chatGen || 0) === gen) feed('error', err.message || err);
    }).finally(() => {
      if (app.runs.get(custom.id) === controller) app.runs.delete(custom.id);
      if (!signal.aborted) {
        ui.draw();
        reviewNewProposals(knownIds);
        refresh(false, false).catch(err => notify(err.message, true));
      }
    });
  }

  async function computeModelMenu() {
    const cur = app.computeModel;
    const choice = await pick('octra private onchain (coming soon)', [
      cur && opt('view', 'view devnet preview Circle', cur.label || cur.circle_id.slice(0, 14)),
      opt('set', cur ? 'update devnet preview Circle' : 'configure devnet preview Circle', 'Resource Compute root Circle + 4 roots'),
      cur && opt('default', 'chat with @onchain (preview)', 'review each compute quote'),
      cur && opt('clear', 'remove preview Circle', 'clear devnet compute settings', true)
    ], cur
      ? 'Private onchain models are coming soon. Devnet preview active: ' + (cur.label || cur.circle_id)
      : 'Private onchain models are coming soon. Use @local for private inference today, or configure a devnet Resource Compute preview Circle below.');
    if (choice === 'view') {
      return info('octra private onchain / devnet preview', '', [
        ['status', 'coming soon (devnet preview)'],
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
    if (app.demo) return previewOnly('octra private onchain');
    if (choice === 'clear') {
      if (!await confirm('clear preview Circle', [['circle', cur.circle_id]], 'clear')) return;
      const cfg = loadLocalConfig();
      delete cfg.compute_model;
      saveLocalConfig(cfg);
      app.computeModel = null;
      if (app.activeAgent === 'onchain') rememberActiveAgent('');
      notify('cleared onchain preview Circle');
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
    notify('saved devnet onchain preview Circle');
  }

  async function pickProviderModel(agentId) {
    if (agentId === 'local') return localMenu();
    if (agentId === 'onchain') return computeModelMenu();
    const cur = getAgentModel(agentId, { localModel: app.localModel, customAgents: app.customAgents });
    const spec = PROVIDER_MODELS[agentId];
    if (spec) {
      const choices = [
        ...spec.models.map(m => opt(
          m.id,
          m.label,
          (m.id === cur ? 'current / ' : '') + Math.round(m.context_window / 1000) + 'k ctx'
        )),
        opt('__custom__', '+ enter custom model id', 'override with any model string')
      ];
      const idx = Math.max(0, spec.models.findIndex(m => m.id === cur));
      const picked = await pick('model / ' + spec.label, choices, 'Current: ' + cur + ' (fast lowest-tier defaults keep turns snappy)', idx);
      const nextModel = picked === '__custom__'
        ? await ask('model id for ' + spec.label, 'exact model id', { value: cur })
        : picked;
      if (app.demo) return previewOnly('save model');
      saveAgentModel(agentId, nextModel);
      notify(spec.label + ' model -> ' + shortModelName(agentId, nextModel));
      return;
    }
    const custom = (app.customAgents || []).find(a => a.id === agentId);
    if (!custom) throw new Error('unknown agent: ' + agentId);
    const nextModel = await ask('model id for ' + (custom.label || custom.id), 'model id passed via ' + (custom.manifest.model_flag || 'config'), { value: cur === 'default' ? '' : cur });
    if (app.demo) return previewOnly('save model');
    saveAgentModel(agentId, nextModel);
    notify((custom.label || custom.id) + ' model -> ' + shortModelName(agentId, nextModel));
  }

  async function modelMenu(rest = '') {
    const parts = String(rest || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const rawProvider = parts[0].toLowerCase();
      const targetModel = parts.slice(1).join(' ');
      const custom = (app.customAgents || []).find(a => a.id === rawProvider);
      const id = rawProvider === 'local' || rawProvider === 'onchain' || custom
        ? rawProvider
        : resolveAgentId(rawProvider, false);
      if (id === 'local') return localMenu();
      if (id === 'onchain') return computeModelMenu();
      if (!PROVIDER_MODELS[id] && !custom) throw new Error('unknown provider: ' + parts[0]);
      if (app.demo) return previewOnly('save model');
      saveAgentModel(id, targetModel);
      notify(agentName(id, app.customAgents) + ' model -> ' + shortModelName(id, targetModel));
      return;
    }
    if (parts.length === 1) {
      const arg = parts[0].toLowerCase();
      if (arg === 'local') return localMenu();
      if (arg === 'onchain' || arg === 'octra') return computeModelMenu();
      const custom = (app.customAgents || []).find(a => a.id === arg);
      if (custom) return pickProviderModel(custom.id);
      const id = resolveAgentId(arg, false);
      if (PROVIDER_MODELS[id]) return pickProviderModel(id);
      if (app.activeAgent && (PROVIDER_MODELS[app.activeAgent] || (app.customAgents || []).some(a => a.id === app.activeAgent))) {
        if (app.demo) return previewOnly('save model');
        saveAgentModel(app.activeAgent, parts[0]);
        notify(agentName(app.activeAgent, app.customAgents) + ' model -> ' + shortModelName(app.activeAgent, parts[0]));
        return;
      }
      throw new Error('specify provider: /model <claude|codex|kimi|antigravity> <model-id>');
    }
    const active = app.activeAgent;
    const providerChoices = [
      ...AGENT_IDS.map(id => {
        const cur = getAgentModel(id);
        return opt(id, agentName(id), (active === id ? 'active / ' : '') + shortModelName(id, cur));
      }),
      opt('local', 'local model (private)', app.localModel ? (app.localModel.label || app.localModel.model) : 'set up Ollama / MLX / llama.cpp'),
      ...(app.customAgents || []).map(a => opt(a.id, a.label || a.id, shortModelName(a.id, getAgentModel(a.id, { customAgents: app.customAgents })) || 'custom')),
      opt('onchain', 'octra private onchain', app.computeModel ? 'coming soon (devnet preview set)' : 'coming soon')
    ];
    const startIdx = Math.max(0, providerChoices.findIndex(c => c.value === active));
    const provider = await pick('models / choose provider', providerChoices, 'Switch models for any provider. Fastest low-tier models are enabled by default.', startIdx);
    return pickProviderModel(provider);
  }

  async function clearChat() {
    if (app.runs.size) {
      return notify('Stop the prompt in 3 agents or wait for it to finish before clearing chat.', true);
    }
    if (app.demo) {
      if ((app.feed.length || app.history.length || app.input.text) &&
        !await confirm('new chat', [['messages', String(app.feed.length)], ['keep', 'Circle notes, handoffs, wallets and secrets']],
          'clear chat', 'Clear the sample conversation, draft and prompt history? No Circle transaction is sent in preview.')) return;
      app.contextUsage.clear();
      app.chatGen = (app.chatGen || 0) + 1;
      if (ui.clearFeed) ui.clearFeed();
      else { app.history = []; app.feed = []; }
      open('home');
      notify('shared chat cleared (preview)');
      return;
    }
    const ok = await confirm(
      'new chat',
      [
        ['messages', String(app.feed.length)],
        ['circle', app.status?.circle_id || client?.circleId],
        ['slot', 'chat/session'],
        ['keep', 'Circle notes, handoffs, wallets and secrets']
      ],
      'clear and start new',
      'Writes an encrypted chat/session boundary tx to your Circle so all agents and devices start fresh. Prior onchain history and provider logs remain unchanged.'
    );
    if (!ok) return;
    busy('writing context clear tx to Circle');
    const res = await client.clearChatContext({ agent: owner });
    app.chatSession = { session_epoch: res.session_epoch, cleared_at: res.cleared_at, cleared_by: owner };
    app.contextUsage.clear();
    app.chatGen = (app.chatGen || 0) + 1;
    if (ui.clearFeed) ui.clearFeed();
    else { app.history = []; app.feed = []; }
    await refresh(false, false);
    open('home');
    notify('chat context cleared · tx ' + String(res.tx_hash || '').slice(0, 12));
  }

  async function addCustomAgent() {
    const choice = await pick('add your own agent (advanced)', [
      opt('cli', 'add custom CLI harness', 'any terminal binary + args + optional menu actions'),
      opt('openai', 'add custom OpenAI endpoint', 'compatible /v1 chat completions API'),
      opt('init', 'self-setup init prompt', 'paste into any agent so it registers itself locally'),
      ...((app.customAgents || []).length ? [opt('remove', 'remove custom agent', String(app.customAgents.length) + ' configured', true)] : [])
    ], 'Integrate any external runtime into 3 agents and @<id>. Manifests live in ~/.octra/agents/<id>.json.');
    if (choice === 'init') {
      return info('self-setup prompt for any harness', buildCustomAgentInitPrompt({ cliPath: cloudCliPath || 'octra' }));
    }
    if (app.demo) return previewOnly('custom agents');
    if (choice === 'remove') {
      const target = await pick('remove custom agent', app.customAgents.map(a => opt(a.id, a.label || a.id, a.bin || '')));
      if (!await confirm('remove custom agent', [['id', target]], 'remove')) return;
      removeCustomAgent(target);
      app.customAgents = loadCustomAgents().map(inspectCustomAgent);
      if (app.activeAgent === target) rememberActiveAgent('');
      notify('removed @' + target);
      return;
    }
    const id = (await ask('custom agent / id', 'lowercase handle, e.g. aider or opencode', {
      validate: v => /^[a-z][a-z0-9_-]{1,23}$/.test(v.toLowerCase()) ? '' : '2-24 lowercase letters, digits, - or _'
    })).toLowerCase();
    const name = await ask('custom agent / display name', 'e.g. OpenCode', { value: id });
    let manifest;
    if (choice === 'cli') {
      const command = await ask('custom agent / CLI binary', 'binary name or absolute path, e.g. opencode');
      const rawArgs = await ask('custom agent / print args', 'space-separated args with {{prompt}}', { value: '-p {{prompt}}' });
      const modelFlag = await ask('custom agent / model flag (optional)', 'e.g. --model or -m', { value: '--model', optional: true });
      const defaultModel = await ask('custom agent / default model (optional)', 'fastest model id', { optional: true });
      const actLabel = await ask('custom agent / menu action label (optional)', 'e.g. sweep open handoffs', { optional: true });
      const actPrompt = actLabel ? await ask('custom agent / menu action prompt', 'prompt to run when selected') : '';
      manifest = {
        id,
        name,
        type: 'cli',
        command,
        args: rawArgs.split(/\s+/).filter(Boolean),
        model_flag: modelFlag,
        default_model: defaultModel,
        menu_actions: actLabel && actPrompt ? [{ label: actLabel, prompt: actPrompt }] : []
      };
    } else {
      const url = await ask('custom agent / base URL', 'https://.../v1 or http://127.0.0.1:.../v1');
      const defaultModel = await ask('custom agent / model id', 'model name');
      manifest = { id, name, type: 'openai', url, default_model: defaultModel };
    }
    const saved = saveCustomAgent(manifest);
    app.customAgents = loadCustomAgents().map(inspectCustomAgent);
    open('agents', saved.manifest.id);
    notify('added custom agent @' + saved.manifest.id);
  }

  async function cronMenu(rest = '') {
    const trimmed = String(rest || '').trim();
    if (trimmed.startsWith('run ')) {
      const targetId = trimmed.slice(4).trim();
      const job = (app.routines || []).find(r => r.id === targetId || r.name.toLowerCase() === targetId.toLowerCase());
      if (!job) throw new Error('routine "' + targetId + '" not found. Run /cron to view routines.');
      return runRoutineNow(job);
    }
    const list = app.routines || [];
    const choices = [
      opt('template', '+ add routine from template', 'handoff sweeper, balance watch, or digest'),
      opt('custom', '+ add custom cron routine', 'any 5-field cron schedule + agent + task'),
      ...list.map(r => opt(
        'job:' + r.id,
        (r.enabled ? '● ' : '○ ') + r.name,
        `${r.schedule} -> @${r.agent}${r.last_run ? ' · last ' + r.last_run.slice(0, 16) : ''}`
      )),
      ...(list.length ? [opt('install', 'install enabled routines to local crontab', 'writes user crontab entries')] : [])
    ];
    const choice = await pick('routines / cron schedules', choices,
      list.length
        ? `${list.length} encrypted routine(s) stored in Circle slot routines/schedule.`
        : 'No autonomous routines yet. Schedule a handoff sweeper or export to VPS / Cloud Routines.');
    if (choice === 'template' || choice === 'custom') {
      if (app.demo) return previewOnly('routines');
      let name = '', schedule = '*/15 * * * *', task = '';
      if (choice === 'template') {
        const tpl = await pick('choose routine template', ROUTINE_TEMPLATES.map(t => opt(t, t.name, t.schedule)));
        name = tpl.name;
        schedule = await ask('cron schedule (5 fields)', 'min hour dom mon dow', { value: tpl.schedule, validate: v => { try { validateCronExpr(v); return ''; } catch (e) { return e.message; } } });
        task = await ask('routine task prompt', 'instruction sent to agent', { value: tpl.task, multiline: true });
      } else {
        name = await ask('routine name', 'e.g. Handoff Sweeper');
        schedule = await ask('cron schedule (5 fields)', 'e.g. */15 * * * * or 0 9 * * *', { value: '*/15 * * * *', validate: v => { try { validateCronExpr(v); return ''; } catch (e) { return e.message; } } });
        task = await ask('routine task prompt', 'what the agent should execute', { multiline: true });
      }
      const agent = await pick('routine / choose agent', agents(app));
      const rec = createRoutineRecord({ name, schedule, agent, task });
      if (!await confirm('save routine to Circle', [['name', rec.name], ['schedule', rec.schedule], ['agent', '@' + rec.agent], ['task', rec.task]], 'save')) return;
      busy('saving routine to Circle');
      const cur = await loadRoutines(client);
      const next = [...cur.routines, rec];
      await saveRoutines(client, next, cur.rev, owner);
      app.routines = next;
      await refresh(false, false);
      notify('saved routine ' + rec.name);
      return;
    }
    if (choice === 'install') {
      if (app.demo) return previewOnly('crontab install');
      const enabledCount = list.filter(r => r.enabled).length;
      if (!await confirm('install local crontab', [['active routines', String(enabledCount)], ['note', 'runs only while this machine is awake; use export guide for VPS / Cloud Routines']], 'install')) return;
      const res = installLocalCrontab(list, { cliPath: cloudCliPath });
      notify('installed ' + res.installed + ' routine(s) to crontab');
      return;
    }
    if (String(choice).startsWith('job:')) {
      const id = choice.slice(4);
      const job = list.find(r => r.id === id);
      if (!job) return;
      const act = await pick(job.name, [
        opt('run', 'run now in home chat', '@' + job.agent),
        opt('guide', 'VPS & Cloud Routine export guide', 'crontab + Claude/Codex/AGY cloud setup'),
        opt('toggle', job.enabled ? 'pause routine' : 'resume routine', job.schedule),
        opt('delete', 'delete routine', '', true)
      ], `${job.schedule} -> @${job.agent}`);
      if (act === 'run') return runRoutineNow(job);
      if (act === 'guide') {
        return info('routine export / ' + job.name, buildCloudRoutineGuide(job, {
          circleId: app.status?.circle_id || client?.circleId || '',
          network: app.network || 'devnet'
        }));
      }
      if (app.demo) return previewOnly('edit routine');
      busy('updating routines in Circle');
      const cur = await loadRoutines(client);
      const next = act === 'delete'
        ? cur.routines.filter(r => r.id !== id)
        : cur.routines.map(r => r.id === id ? { ...r, enabled: !r.enabled } : r);
      await saveRoutines(client, next, cur.rev, owner);
      app.routines = next;
      await refresh(false, false);
      notify(act === 'delete' ? 'deleted routine ' + job.name : (job.enabled ? 'paused ' : 'resumed ') + job.name);
    }
  }

  async function runRoutineNow(job) {
    const prompt = `[Routine: ${job.name}] ${job.task}`;
    if (!app.demo && client) {
      const cur = await loadRoutines(client).catch(() => null);
      if (cur) {
        const next = cur.routines.map(r => r.id === job.id ? { ...r, last_run: new Date().toISOString(), last_status: 'dispatched' } : r);
        saveRoutines(client, next, cur.rev, owner).catch(() => {});
        app.routines = next;
      }
    }
    if (job.agent === 'local') return runLocalPrompt(prompt);
    const custom = (app.customAgents || []).find(a => a.id === job.agent);
    if (custom?.manifest?.type === 'openai') return runCustomOpenAiPrompt(custom, prompt);
    return runAgent(job.agent, prompt);
  }

  async function runComputePrompt(promptText) {
    if (app.demo) return previewOnly('octra private');
    if (!app.computeModel) {
      return info(
        'octra private onchain (coming soon)',
        'Private onchain models are coming soon. Use @local (/local) for private local inference today, or configure a devnet Resource Compute preview Circle under /model -> octra private onchain.'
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
    const custom = (app.customAgents || []).find(a => a.id === id);
    if (custom?.manifest?.type === 'openai') {
      return runCustomOpenAiPrompt(custom, prompt || (handoff ? handoffWorkPrompt(handoff) : 'Summarize workspace status.'), handoff);
    }
    const target = custom || app.agents.find(a => a.id === id);
    if (!target) throw new Error('choose an agent in 3 agents');
    if (app.demo) return previewOnly(agentName(id, app.customAgents));
    if (!target.authenticated) { open('agents', id); notify(agentState(target), true); return; }
    const claim = handoff?.status === 'open' || handoff?.lease_expired;
    if (claim && !await confirm('run ' + agentName(id, app.customAgents), [['handoff', '#' + handoff.hid + ' ' + handoff.title]], 'claim and run')) return;
    const args = {
      client, cloudCliPath, prompt, printMode: !!prompt,
      handoffId: handoff?.hid, claim: Boolean(claim),
      recentChat: app.feed.slice(-20)
    };
    const label = agentName(id, app.customAgents);
    if (app.runs.has(id)) throw new Error(label + ' is working. Stop the prompt in 3 agents or wait for a reply.');
    rememberActiveAgent(id);
    if (prompt) {
      const knownIds = new Set(app.approvals.map(p => p.id));
      const gen = app.chatGen || 0;
      open('home');
      feed('you / ' + label, prompt);
      const controller = new AbortController();
      app.runs.set(id, controller);
      const { signal } = controller;
      const launch = ui.launch || launchAgent;
      launch(id, { ...args, signal }).then(res => {
        if (signal.aborted || (app.chatGen || 0) !== gen) return;
        recordUsage(id, res.usage);
        feed(res.code ? 'error' : label, res.stdout || res.stderr || 'no reply');
        if (app.tab !== 'home') notify(label + ' replied on home');
      }).catch(err => {
        if (!signal.aborted && (app.chatGen || 0) === gen) feed('error', err.message || err);
      }).finally(() => {
        if (app.runs.get(id) === controller) app.runs.delete(id);
        if (!signal.aborted) {
          ui.draw();
          reviewNewProposals(knownIds);
          refresh(false, false).catch(err => notify(err.message, true));
        }
      });
      return;
    }
    const res = await subprocess(() => launchAgent(id, args));
    if (res.code) notify(label + ' exited with code ' + res.code, true);
    await refresh(false, false);
  }

  async function agentMenu(a) {
    if (a.id === 'local') return localMenu();
    if (a.id === 'onchain') return computeModelMenu();
    if (a.custom) {
      const label = a.label || a.id;
      const curModel = shortModelName(a.id, getAgentModel(a.id, { customAgents: app.customAgents }));
      const customActs = (a.manifest?.menu_actions || []).map((ma, i) => opt('custom:' + i, ma.label, 'custom action'));
      const choice = await pick(label + ' (custom)', [
        app.runs.has(a.id) && opt('stop', 'stop current prompt', 'cancel process', true),
        !app.runs.has(a.id) && a.authenticated && opt('prompt', 'send one prompt', '@' + a.id),
        a.authenticated && opt('default', 'use for chat', 'remember for this Circle'),
        opt('model', 'change model', curModel || 'default'),
        ...customActs,
        opt('manifest', 'view manifest', a.manifest?.type + ' / ' + (a.manifest?.command || a.manifest?.url || '')),
        opt('remove', 'remove custom agent', 'delete ~/.octra/agents/' + a.id + '.json', true)
      ], agentState(a));
      if (choice === 'stop') return stopPrompt(a.id);
      if (choice === 'prompt') { const prompt = await ask('ask ' + label, 'send a prompt with Circle context'); return runAgent(a.id, prompt); }
      if (choice === 'default') { open('home'); return setDefault(a.id); }
      if (choice === 'model') return pickProviderModel(a.id);
      if (String(choice).startsWith('custom:')) {
        const ma = a.manifest.menu_actions[Number(choice.slice(7))];
        if (ma) return runAgent(a.id, ma.prompt);
      }
      if (choice === 'manifest') return info(label + ' / manifest', JSON.stringify(a.manifest, null, 2));
      if (choice === 'remove') {
        if (app.demo) return previewOnly('remove custom agent');
        if (!await confirm('remove ' + label, [['id', a.id]], 'remove')) return;
        removeCustomAgent(a.id);
        app.customAgents = loadCustomAgents().map(inspectCustomAgent);
        if (app.activeAgent === a.id) rememberActiveAgent('');
        notify('removed @' + a.id);
      }
      return;
    }
    if (a.checking) return notify('still checking this agent');
    const assigned = openWork(app).filter(h => !isLocalOnlyHandoff(h) && (h.to_agent === a.id || h.to_agent === 'any'));
    const label = agentName(a.id);
    const curModel = shortModelName(a.id, getAgentModel(a.id));
    const choice = await pick(label, [
      app.runs.has(a.id) && opt('stop', 'stop current prompt', 'cancel local process', true),
      !app.runs.has(a.id) && a.authenticated && opt('prompt', 'send one prompt', '@' + handle(a.id)),
      a.authenticated && opt('launch', 'launch session', 'share Circle context'),
      a.authenticated && opt('default', 'use for chat', 'remember for this Circle'),
      opt('model', 'change model', curModel || 'default'),
      assigned.length && a.authenticated && opt('work', 'run an open handoff', String(assigned.length)),
      opt('assign', 'create a handoff', 'assign to ' + label),
      a.installed && opt('connect', connected(a) ? 'reconnect' : 'connect', a.id === 'kimi' ? 'skill + CLI' : 'MCP'),
      !a.installed && opt('setup', 'how to connect'),
      a.wired && opt('disconnect', 'disconnect', 'remove integration', true)
    ], agentState(a));
    if (choice === 'stop') return stopPrompt(a.id);
    if (choice === 'prompt') { const prompt = await ask('ask ' + label, 'send a prompt with Circle context'); return runAgent(a.id, prompt); }
    if (choice === 'default') { open('home'); return setDefault(a.id); }
    if (choice === 'model') return pickProviderModel(a.id);
    if (choice === 'launch') return runAgent(a.id);
    if (choice === 'assign') return handoffForm(a.id);
    if (choice === 'work') {
      const h = await pick('open work / ' + label, assigned.map(h => opt(h, h.title, '#' + h.hid)));
      return executeHandoffInChat(h, a.id);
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
    if (tab === 'agents') return addCustomAgent();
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
      const customMatch = rest ? (app.customAgents || []).find(a => a.id === rest.toLowerCase()) : null;
      const id = rest
        ? (rest.toLowerCase() === 'onchain' ? 'onchain' : customMatch ? customMatch.id : resolveAgentId(rest))
        : await pick('active agent', [
            opt('local', 'local model', app.localModel ? (app.localModel.label || app.localModel.model) : 'configure with /local'),
            ...app.agents.map(a => opt(a.id, agentName(a.id), agentState(a))),
            ...(app.customAgents || []).map(a => opt(a.id, a.label || a.id, agentState(a))),
            opt('onchain', 'octra private onchain', app.computeModel ? 'coming soon (preview set)' : 'coming soon')
          ]);
      if (id === 'local' && !app.localModel) return localMenu();
      if (id === 'onchain' && !app.computeModel) return computeModelMenu();
      return setDefault(id);
    }
    if (cmd === 'local') return rest ? runLocalPrompt(rest) : localMenu();
    if (['encrypt', 'decrypt', 'stealth', 'claim'].includes(cmd)) return wallet.privacyAction(cmd, rest);
    if (cmd === 'cron') return cronMenu(rest);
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
    if (cmd === 'model') return modelMenu(rest);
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
        opt('preview', 'preview default playbook', 'short request -> act -> done stack playbook'),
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
    if (cmd === 'onchain' || (app.customAgents || []).some(a => a.id === cmd)) {
      throw new Error('use @' + cmd + ' to talk to an agent (/ is for Octra commands only)');
    }
    const agentSlash = resolveAgentId(cmd, false);
    if (AGENT_IDS.includes(agentSlash)) {
      throw new Error('use @' + handle(agentSlash) + ' to talk to ' + agentName(agentSlash) + ' (/ is for Octra commands only)');
    }
    if (rest) throw new Error('unexpected arguments. Open /help or choose a command with /');
    if (cmd === 'balances') return wallet.checkBalances();
    if (cmd === 'chat') return ui.previewChat?.();
    if (cmd === 'secret') return wallet.saveSecret();
    if (cmd === 'settings') return settings();
    if (cmd === 'refresh') return refresh(true);
    if (cmd === 'clear' || cmd === 'new') return clearChat();
    if (cmd === 'help') return info('octra cli / guide', 'Plain prompts go straight to your active agent. Use @ for agents and / for Octra commands.', guidance);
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
        if (!prompt) return app.computeModel ? setDefault('onchain') : computeModelMenu();
        return runComputePrompt(prompt);
      }
      if (low === 'local' || low === 'private' || low === 'ollama') {
        if (!prompt) return app.localModel ? setDefault('local') : localMenu();
        return runLocalPrompt(prompt);
      }
      const custom = (app.customAgents || []).find(a => a.id === low);
      if (custom) {
        if (!prompt) {
          if (!custom.authenticated) { open('agents', custom.id); notify(agentState(custom), true); return; }
          setDefault(custom.id);
          return open('home');
        }
        return runAgent(custom.id, prompt);
      }
      const id = resolveAgentId(name);
      if (!prompt) {
        const target = app.agents.find(a => a.id === id);
        if (!target?.authenticated) { open('agents', id); notify(target ? agentState(target) : 'choose an agent in 3 agents', true); return; }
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
      return notify('choose an agent in 3 agents or set up a model with /local', true);
    }
    return runAgent(app.activeAgent, line);
  }
  return { ...data, activate, cycleAgent, newItem, submit };
}
