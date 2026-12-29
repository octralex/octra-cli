import { AGENT_IDS, connectAgent, launchAgent, resolveAgentId, unwireAgentIntegration } from './agents.mjs';
import { buildModelPromptParams, DEFAULT_COMPUTE_LIMITS, validateComputeSpec } from './compute.mjs';
import { normalizeSlotName } from './crypto.mjs';
import { executeIntent, findWallet, parseIntent, tryParseIntent } from './intents.mjs';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.mjs';
import { loadLocalConfig, saveActiveAgent, saveLocalConfig, sessionCall, updateWorkspaceVault } from './session.mjs';
import { agentName, agentState, connected, current, handle, openWork, reviewFields, sections } from './workspace.mjs';
import { createData } from './workspace-data.mjs';
import { walletActions } from './actions-wallet.mjs';

const opt = (value, label, hint = '', danger = false) => ({ value, label, hint, danger });
const agents = () => AGENT_IDS.map(id => opt(id, agentName(id), '@' + handle(id)));
const guidance = [
  ['tab', 'next section, shift+tab goes back'],
  ['1 to 7', sections.join(', ')],
  ['ctrl+k', 'find a command or workspace item'],
  ['enter', 'open actions for the current item'],
  ['a', 'open the first pending request for this agent or wallet'],
  ['n', 'create in the current section'],
  ['r', 'refresh the workspace'], ['ctrl+j', 'new line in a note or message'], ['pgup/dn', 'scroll details or activity'],
  ['esc', 'go home, cancel or clear activity'],
  ['/', 'browse commands and complete with tab'], ['@codex', 'switch chat to codex (optional prompt)'],
  ['balances', 'check all wallets'], ['send', 'send 2 OCT to alice'],
  ['handoff', 'handoff to codex: review the build'],
  ['memory', 'remember release/notes: draft ready'],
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
    const pinned = await pick('save note', [
      opt(false, 'save to memory', 'order by last update'), opt(true, 'save and pin', 'keep at the top')
    ], slot, old?.pinned ? 1 : 0);
    return writeNote({ ...old, slot, title, body, pinned }, old);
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

  async function createHandoff({ toAgent, title, summary, ctxSlot, priority }) {
    let hid;
    if (app.demo) {
      hid = Math.max(0, ...app.handoffs.map(o => o.hid)) + 1;
      app.handoffs.unshift({ hid, from_agent: owner, to_agent: toAgent, title, summary,
        priority, ctx_slots: ctxSlot ? [ctxSlot] : [], status: 'open' });
    } else {
      busy('saving encrypted handoff');
      ({ hid } = await client.createHandoff({ fromAgent: owner, toAgent, title, summary, ctxSlot, priority }));
      await refresh(false, false);
    }
    open('handoffs', hid);
    notify('handoff #' + hid + ' for ' + agentName(toAgent));
  }
  async function handoffForm(agent = '', slot = '') {
    const toAgent = agent || await pick('new handoff / assign to', [opt('any', 'any agent'), ...agents()]);
    const title = await ask('handoff / task for ' + agentName(toAgent), 'what needs doing?');
    const summary = await ask('handoff / instructions', 'optional context and next steps', { optional: true, multiline: true });
    const notes = app.memory.filter(o => !o.locked);
    const ctxSlot = slot || (notes.length ? await pick('handoff / attach a note', [
      opt('', 'continue without a note'), ...notes.map(o => opt(o.slot, o.title || o.slot, o.slot))
    ]) : '');
    const priority = await pick('handoff / priority', ['normal', 'high', 'urgent', 'low'].map(p => opt(p, p)));
    if (await confirm('review handoff', [['to', agentName(toAgent)], ['task', title], ['instructions', summary],
      ['memory', ctxSlot], ['priority', priority]], 'create')) {
      return createHandoff({ toAgent, title, summary, ctxSlot, priority });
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
      const id = await pick('run handoff #' + o.hid, agents(), o.title, Math.max(0, AGENT_IDS.indexOf(o.to_agent)));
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

  async function modelMenu() {
    const cur = app.computeModel;
    const choice = await pick('onchain compute model', [
      cur && opt('view', 'view configured model', cur.label || cur.circle_id.slice(0, 14)),
      opt('set', cur ? 'update model Circle' : 'configure model Circle', 'set root Circle and 4 roots'),
      cur && opt('default', 'use as default for prompts', 'route plain prompts via Resource Compute'),
      cur && opt('clear', 'clear model config', 'remove local model settings', true)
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
    if (choice === 'default') return setDefault('onchain');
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
        app.runs.delete(id);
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
    if (a.checking) return notify('still checking this agent');
    const assigned = openWork(app).filter(h => h.to_agent === a.id || h.to_agent === 'any');
    const label = agentName(a.id);
    const choice = await pick(label, [
      app.runs.has(a.id) && opt('stop', 'stop current prompt', 'cancel local process', true),
      !app.runs.has(a.id) && a.authenticated && opt('prompt', 'send one prompt', '@' + handle(a.id)),
      a.authenticated && opt('launch', 'launch session', 'share Circle context'),
      a.authenticated && opt('default', 'use as default', 'for this session'),
      assigned.length && a.authenticated && opt('work', 'run an open handoff', String(assigned.length)),
      opt('assign', 'create a handoff', 'assign to ' + label),
      a.installed && opt('connect', connected(a) ? 'reconnect' : 'connect', a.id === 'kimi' ? 'skill + CLI' : 'MCP'),
      !a.installed && opt('setup', 'how to connect'),
      a.wired && opt('disconnect', 'disconnect', 'remove integration', true)
    ], agentState(a));
    if (choice === 'stop') {
      if (await confirm('stop ' + label, [], 'stop prompt', 'Completed actions will remain in the workspace.')) {
        app.runs.get(a.id)?.abort();
        notify('stopped ' + label);
      }
      return;
    }
    if (choice === 'prompt') { const prompt = await ask('ask ' + label, 'send a prompt with Circle context'); return runAgent(a.id, prompt); }
    if (choice === 'default') return setDefault(a.id);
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
        : await pick('default agent', [
            ...app.agents.map(a => opt(a.id, agentName(a.id), agentState(a))),
            opt('onchain', 'octra compute', app.computeModel ? (app.computeModel.label || app.computeModel.circle_id.slice(0, 14)) : 'configure with /model')
          ]);
      return setDefault(id);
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
    if (cmd === 'send') return wallet.send();
    if (cmd === 'balances') return wallet.checkBalances();
    if (cmd === 'secret') return wallet.saveSecret();
    if (cmd === 'settings') return settings();
    if (cmd === 'refresh') return refresh(true);
    if (cmd === 'clear') {
      if (ui.clearFeed) ui.clearFeed();
      else { app.history = []; app.feed = []; }
      return open('home');
    }
    if (cmd === 'help') return info('octra cli / keys and prompts', 'Plain prompts go to your default agent with shared Circle context. Keep secrets in /secret.', guidance);
    if (cmd === 'lock') return lock();
    if (['exit', 'quit', 'q'].includes(cmd)) return quit();
    throw new Error('unknown command. Type / to browse commands');
  }
  async function submit(line) {
    if (line.startsWith('/')) return slash(line);
    if (line.startsWith('@')) {
      const [, name, prompt = ''] = line.match(/^@(\S+)(?:\s+([\s\S]+))?$/) || [];
      if (name?.toLowerCase() === 'onchain') {
        if (!prompt) return app.computeModel ? setDefault('onchain') : modelMenu();
        return runComputePrompt(prompt);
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
    const intent = tryParseIntent(line);
    if (!intent) {
      if (/\b(secret|password|private[ _-]?key|seed phrase|api[ _-]?key)\b/i.test(line)) throw new Error('use /secret for private values. Nothing was sent.');
      if (/^(?:(?:please|can\s+you|could\s+you)\s+)?(?:send|transfer|pay|sign|approve|reject|(?:call|view|invoke|query)\s+circle|remember|handoff|balance)\b/i.test(line)) {
        try { parseIntent(line); }
        catch (err) {
          feed('you', line);
          throw new Error(err.message.startsWith('could not parse')
            ? 'try: send 0.1 OCT to <address or wallet>, or check /help. Nothing was sent.'
            : err.message);
        }
      }
      if (app.activeAgent === 'onchain') return runComputePrompt(line);
      if (!app.activeAgent) {
        if (app.computeModel) return runComputePrompt(line);
        open('agents');
        return notify('choose an agent in /agents or configure /model', true);
      }
      return runAgent(app.activeAgent, line);
    }
    const destinations = { list_wallets: 'wallets', list_contexts: 'memory', list_handoffs: 'handoffs', list_proposals: 'approvals', address: 'wallets' };
    if (destinations[intent.action]) return open(destinations[intent.action], intent.action === 'address' ? 'octra' : null);
    if (intent.action === 'status') return info('workspace', '', [
      ['name', app.workspace], ['network', app.network], ['Circle', app.status?.circle_id], ['address', app.status?.address],
      ['agent session', app.demo ? 'preview' : app.session ? 'unlocked' : 'unavailable']
    ]);
    if (intent.action === 'balances_all') return wallet.checkBalances();
    if (intent.action === 'balance') {
      const w = findWallet(app.wallets, normalizeSlotName(intent.wallet));
      if (!w) throw new Error('wallet not found. Open /wallets to check the name.');
      return wallet.checkBalances(w);
    }
    if (['approve_proposal', 'reject_proposal'].includes(intent.action)) {
      const p = app.approvals.find(x => x.id === intent.id);
      if (!p) throw new Error('request not found. Open /approvals to see the current queue.');
      open('approvals', p.id);
      return wallet.review(p, intent.action === 'reject_proposal' ? 'reject' : 'review', intent.reason);
    }
    if (intent.action === 'ctx_put') {
      intent.slot = normalizeSlotName(intent.slot);
      const old = app.memory.find(n => n.slot === intent.slot);
      if (await confirm(old ? 'replace note' : 'save note', [['slot', intent.slot], ['content', intent.body]], 'save')) {
        return writeNote({ ...old, title: old?.title || intent.slot, slot: intent.slot, body: intent.body }, old);
      }
      return;
    }
    if (intent.action === 'handoff_create') {
      if (await confirm('create handoff', [['to', agentName(intent.to_agent)], ['task', intent.summary]], 'create')) {
        return createHandoff({ toAgent: intent.to_agent, title: intent.title, summary: intent.summary, priority: 'normal' });
      }
      return;
    }
    if (app.demo) return previewOnly(intent.action.replaceAll('_', ' '));
    busy('preparing ' + intent.action.replaceAll('_', ' '));
    const res = await executeIntent(client, line, { agent: owner });
    if (res.prepared) return wallet.review({ kind: 'tx', ...res.prepared });
    if (res.prepared_sign) {
      const { name, message } = res.prepared_sign;
      const w = findWallet(app.wallets, normalizeSlotName(name));
      if (!w || w.has_signer === false) throw new Error('choose a signing wallet from /wallets');
      return wallet.review({ kind: 'sign', wallet: w.name, message, chain: w.chain, address: w.address });
    }
    feed('octra', JSON.stringify(res.result, null, 2));
  }
  return { ...data, activate, newItem, submit };
}
