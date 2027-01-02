import { AuthError } from './errors.js';
import * as ws from './workspace.js';
import { invalid, labels, option as opt } from './ui-helpers.js';
import { clean } from './terminal.js';
import { ownerSessionToken, saveActiveAgent } from './session.js';
import { copyTextToClipboard } from './recovery.js';
import { findWallet, guidedSend, tryParseIntent } from './intents.js';
import { normalizeSlotName } from './crypto.js';
import { resolveAgentId, AGENT_IDS } from './agents.js';
import path from 'node:path';
import { checkDispatchAccess, adapterAccessPolicy, isSensitiveRootDir, normalizeFolderGrant } from './access.js';
import { agentReplies } from './chat.js';
import { expandHomePath } from './fs-safe.js';
import { createData } from './workspace-data.js';
import { walletActions } from './actions-wallet.js';
import { chatActions } from './actions-chat.js';
import { workActions, recordActions } from './actions-work.js';
import { systemActions } from './actions-system.js';
import { agentsActions } from './actions-agents.js';
import { promptLocalUpgradeCta } from './wizard-local.js';
export { recordActions };
const SECRET_CHAT_RE = /\b(secrets?|passwords?|private[ _-]?keys?|seed phrases?|mnemonics?|api[ _-]?keys?)\b|password\s*=/i;
const noSecret = s => SECRET_CHAT_RE.test(String(s || '')) && invalid('use /secret for private values. nothing was sent.');
export function createActions(app, controls) {
  const notify = (text, err) => controls.notify?.(String(text).slice(0, 70), err);
  const check = id => checkDispatchAccess(ws.agentAccess(app, id));
  const data = createData(app, { ...controls, notify });
  const ui = { task: fn => fn(), ...controls, ...data, notify, noSecret, owner: controls.client?.handle || 'owner' };
  const { open, pick, ask, info, confirm, client } = ui;
  ui.sessionOwnerToken = (session = app.session) => {
    if (client?.signer?.privB64 && session?.session_id) {
      try {
        return ownerSessionToken(client, session);
      } catch (err) {
        if (!(err instanceof AuthError)) throw err;
      }
    }
    return ui.ownerToken || process.env.OCTRA_OWNER_TOKEN || '';
  };
  ui.saved = async (message, tab, id) => {
    await data.refresh(false, false);
    if (tab) open(tab, id);
    notify(message);
  };
  ui.previewOnly = title => info('offline preview · ' + title, 'open a live workspace to use this action. no changes made.');
  ui.liveGuard =
    fn =>
    (...args) =>
      app.demo ? ui.previewOnly('workspace') : fn(...args);
  ui.menuDispatch = async (title, items, description, initial = 0) => {
    const choices = items.filter(Boolean);
    const options = choices.map(([value, label, , hint, danger]) => opt(value, label, hint, danger));
    const selected = await pick(title, options, description, initial);
    return choices.find(([value]) => value === selected)?.[2]?.();
  };
  ui.askForm = async (prefix, fields, defaults = {}) => {
    const values = {};
    for (const [key, field] of Object.entries(fields)) {
      const [hint, config] = Array.isArray(field) ? field : [field];
      values[key] = await ask(prefix + ' · ' + key.replaceAll('_', ' '), hint, { value: String(defaults[key] ?? ''), ...config });
    }
    return values;
  };
  ui.replies = () => agentReplies(app.feed, app.customAgents).map(r => r.entry ?? r);
  ui.wallet = walletActions(app, ui);
  ui.records = recordActions(app, ui);
  const navigation = { activate, cycleAgent, homeChatAction, newItem, setDefault };
  Object.assign(ui, navigation, { rememberActiveAgent, ensureDispatchAccess, maybeWarnFileDerived, dirMenu, stopPrompt });
  for (const factory of [chatActions, workActions, systemActions, agentsActions, commandsActions])
    Object.assign(ui, factory(app, ui));
  return { ...data, ...navigation, submit: ui.submit };
  function rememberActiveAgent(id) {
    const changed = app.activeAgent !== id;
    if (app.activeAgent && changed) app.folderGrant = null;
    app.activeAgent = id;
    const wid = client?.workspaceId || client?.circleId;
    if (!app.demo && changed && wid) saveActiveAgent(wid, id);
  }
  async function ensureDispatchAccess(id, { preserveDraft } = {}) {
    const access = check(id);
    if (access.ok) return { access, agentId: id };
    if (!pick) throw Object.assign(new AuthError(access.reason), { code: access.code });
    const eligible = k => k !== id && k !== 'onchain' && adapterAccessPolicy(k, app.customAgents).circleOnlySupported;
    const ready = ws.readyAgents(app).filter(eligible);
    const choices = ready.map(k => opt('switch:' + k, 'switch to @' + ws.handle(k), 'circle-only enforced'));
    if (access.policy?.shellDirSupported)
      choices.push(opt('allow', 'allow local tools for this session', 'exposes files and shell', true));
    choices.push(opt('cancel', 'cancel'));
    const selected = await pick('circle-only mode unavailable · ' + ws.agentName(id), choices, access.reason);
    if (selected.startsWith('switch:')) {
      const next = selected.slice(7);
      rememberActiveAgent(next);
      return ensureDispatchAccess(next, { preserveDraft });
    }
    const warning = Object.entries({ access: 'local files and shell', duration: 'this session' });
    if (selected === 'allow' && (await confirm('allow local tools for ' + ws.agentName(id), warning, 'allow local tools'))) {
      app.unrestrictedAgents.add(id);
      const result = check(id);
      if (!result.ok) {
        app.unrestrictedAgents.delete(id);
        invalid(result.reason, AuthError);
      }
      return { access: result, agentId: id };
    }
    if (preserveDraft) ui.restoreInput?.(preserveDraft);
    return (notify('nothing was sent'), null);
  }
  async function maybeWarnFileDerived(id) {
    if (id === 'local' || !app.feed.some(m => m.fileDerived) || app.fileWarnedProviders.has(id)) return true;
    const choices = labels({ fresh: 'clear local chat first', continue: 'share recent replies with ' + id, cancel: 'cancel' });
    const selected = await pick('chat contains file-derived replies', choices, 'recent chat may include data from your folder');
    if (selected === 'fresh') return (await ui.clearChat({ quick: true }), !app.feed.length);
    return selected === 'continue' && (app.fileWarnedProviders.add(id), true);
  }
  async function dirMenu(rest = '') {
    if (app.folderGrant && !rest) {
      const choices = labels({ detach: 'detach folder', change: 'change folder', keep: 'keep grant' });
      const act = await pick('folder access active', choices, app.folderGrant.path);
      if (act === 'keep') return;
      if (act === 'detach') rest = 'off';
    }
    if (['off', 'clear', 'detach', 'none'].includes(rest.toLowerCase()))
      return ((app.folderGrant = null), notify('folder detached'));
    const dir = rest || (await ask('attach local folder', 'project folder', { value: process.cwd() }));
    const abs = path.resolve(expandHomePath(dir));
    if (isSensitiveRootDir(abs) && !(await confirm('sensitive folder warning', [['folder', abs]], 'attach anyway'))) return;
    const modes = [
      opt({ mode: 'read', turns: 1 }, 'read only for one turn'),
      opt({ mode: 'read', turns: 10 }, 'read only for ten turns'),
      opt({ mode: 'write', turns: 1 }, 'read and write for one turn'),
      opt({ mode: 'shell', turns: 1 }, 'read, write and shell for one turn', '', true)
    ];
    const hint = 'files may be sent to the provider. switching agents detaches the folder.';
    const grant = await pick('folder access mode · ' + path.basename(abs), modes, hint);
    app.folderGrant = normalizeFolderGrant({ ...grant, path: abs, agent: app.activeAgent || '' });
    notify('attached ' + app.folderGrant.label);
  }
  function setDefault(id) {
    if (!ws.readyAgents(app).includes(id) && id !== 'onchain') invalid('configure ' + id + ' in agents first');
    rememberActiveAgent(id);
    notify('chatting with ' + ws.agentName(id, app.customAgents));
  }
  function cycleAgent(by = 1) {
    const list = ws.readyAgents(app),
      i = list.indexOf(app.activeAgent);
    if (!list.length) return (notify('open agents (tab 3) to connect an agent'), false);
    setDefault(list[i < 0 ? 0 : (i + by + list.length) % list.length]);
    return list.length > 1;
  }
  async function stopPrompt(id) {
    const run = app.runs.get(id);
    if (!run) return notify('prompt finished');
    if (!(await confirm('stop ' + ws.agentName(id), [], 'stop prompt', 'completed actions will remain in the workspace.')))
      return;
    if (app.runs.get(id) !== run) return notify('prompt finished');
    app.runs.delete(id);
    run.abort();
    notify('stopped ' + ws.agentName(id));
  }
  function backupComplete() {
    return app.workspaceMode === 'local' && (app.backupJob?.status === 'complete' || app.backupNeedsCutover);
  }
  function cutover() {
    return ui.promptBackupCutover ? ui.promptBackupCutover() : ui.upgradeToCircle();
  }
  function newItem(tab) {
    if (backupComplete()) return cutover();
    const { wallet, addCustomAgent: agents, noteForm: memory, handoffForm: handoffs } = ui;
    return { agents, memory, handoffs, wallets: wallet.addWallet, secrets: wallet.saveSecret }[tab]?.();
  }
  async function activate() {
    if (backupComplete()) return cutover();
    const [o, tab, wallet] = [ws.current(app), app.tab, ui.wallet];
    if (o?.locked && ['wallets', 'secrets'].includes(tab)) return wallet.legacyRecordMenu(o, ui.upgradeCircle);
    if (!o || o.locked) return notify('this item is unavailable', true);
    const { agentMenu: agents, noteMenu: memory, handoffMenu: handoffs } = ui;
    const { walletMenu: wallets, secretMenu: secrets, review: approvals } = wallet;
    return { agents, wallets, secrets, approvals, memory, handoffs, settings: ui.activateSetting }[tab]?.(o);
  }
  function homeChatAction() {
    const f = ws.nextAction(app);
    return ui.menuDispatch('home actions', [
      ui.replies().length && ['make', 'make handoff from a reply', ui.makeHandoffFromReply],
      ['resume', 'resume work', ui.resumeWorkMenu],
      ['preview', 'preview message', ui.previewChat],
      ['dir', 'manage folder access', dirMenu],
      ['clear', 'clear chat on this device', () => ui.clearChat({ quick: true })],
      ['next', f.title, () => (f.create ? newItem(f.tab) : open(f.tab, f.item?.hid ?? f.item?.id ?? f.item?.name)), f.detail]
    ]);
  }
}
export function commandsActions(app, ui) {
  const { open, wallet, pick, notify, info, refresh, records } = ui;
  const { makeHandoffFromReply: make, resumeWorkMenu: resume, recoveryMenu: recovery, upgradeCircle: upgrade, playbook } = ui;
  const menus = {
    make,
    resume,
    recovery,
    upgrade,
    playbook,
    members: ui.showMembers,
    workspace: ui.workspaceMenu,
    network: ui.switchNetwork,
    backup: ui.upgradeToCircle,
    'upgrade-to-circle': ui.upgradeToCircle,
    'reset-devices': ui.resetAllDevicesChat
  };
  const forms = { dir: ui.dirMenu, cron: ui.cronMenu, model: ui.modelMenu, compute: ui.computeForm, docs: ui.docsMenu };
  async function slash(line) {
    const [, raw, rest = ''] = line.match(/^\/(\S+)(?:\s+([\s\S]*))?$/) || [];
    const cmd = raw?.toLowerCase();
    const tab = { vault: 'wallets', wallet: 'wallets', handoff: 'handoffs', ctx: 'memory' }[cmd] || cmd;
    if (ws.sections.includes(tab) && !rest) return open(tab);
    if (tab === 'wallets' && ['new', 'watch', 'import'].includes(rest)) return wallet.addWallet(rest);
    if (rest === 'new' && ['memory', 'handoffs', 'secrets'].includes(tab)) return ui.newItem(tab);
    if (cmd === 'secret' && rest === 'env') return wallet.saveSecret(null, false, 'env');
    if (cmd === 'agent') {
      const choices = ws.sectionItems(app, 'agents').map(a => opt(a.id, ws.agentName(a.id, app.customAgents), ws.agentState(a)));
      const find = () => choices.find(x => x.value === rest.toLowerCase())?.value || resolveAgentId(rest);
      const id = rest ? find() : await pick('active agent', choices);
      if (id === 'local' && !app.localModel) return ui.localMenu();
      return id === 'onchain' && !app.computeModel ? ui.computeModelMenu() : ui.setDefault(id);
    }
    if (cmd === 'local') return rest ? (noSecret(rest), ui.runLocalPrompt(rest)) : ui.localMenu();
    if (cmd === 'do') {
      const parsed = tryParseIntent(rest);
      if (parsed?.action === 'backup_circle') return ui.upgradeToCircle();
      if (parsed?.action === 'balances_all') return wallet.checkBalances();
      if (parsed?.action === 'address') return wallet.receive();
      if (parsed?.action === 'send')
        return wallet.send(null, false, guidedSend(rest.replace(/^\s*(?:send|transfer|pay)\s+/i, '')));
      if (parsed?.action === 'privacy')
        return wallet.privacyAction(parsed.op, [parsed.amount, parsed.to].filter(Boolean).join(' '));
      const listTab = {
        list_wallets: 'wallets',
        list_handoffs: 'handoffs',
        list_contexts: 'memory',
        list_proposals: 'approvals'
      };
      if (Object.hasOwn(listTab, parsed?.action)) return open(listTab[parsed.action]);
      invalid('use /backup, /send, /balances, /encrypt, or ask an @agent');
    }
    if (['encrypt', 'decrypt', 'stealth', 'claim'].includes(cmd)) return wallet.privacyAction(cmd, rest);
    if (Object.hasOwn(menus, cmd)) return menus[cmd]();
    if (Object.hasOwn(forms, cmd)) return (cmd === 'compute' && rest && noSecret(rest), forms[cmd](rest));
    if (cmd === 'records') return records.menu(rest);
    if (cmd === 'push' && !app.demo && app.workspaceMode === 'local') return promptLocalUpgradeCta(ui, 'git push');
    if (cmd === 'checkout' || cmd === 'capacity') return records[cmd]();
    if (tab === 'handoffs' && rest === 'import') return records.importFile();
    if (['activity', 'dashboard', 'deep-reflect'].includes(cmd))
      return records.browse(cmd === 'deep-reflect' ? 'history' : cmd, rest);
    if (['decision', 'reflect', 'ask', 'quest', 'todo'].includes(cmd))
      return records.entry(cmd === 'ask' ? 'question' : cmd, rest);
    if (['receive', 'fund', 'history', 'txs'].includes(cmd)) {
      const w = rest ? findWallet(app.wallets, normalizeSlotName(rest)) : null;
      if (rest && !w) invalid('wallet "' + rest + '" not found');
      return cmd === 'history' || cmd === 'txs' ? wallet.showHistory(w) : wallet.receive(w);
    }
    if (cmd === 'send') return wallet.send(null, false, guidedSend(rest));
    if (cmd === 'sign') {
      if (app.demo) return ui.previewOnly('sign message');
      const m = rest.match(/^(?:(?:with|using)\s+)?([a-zA-Z0-9_./-]+)\s*:\s*([\s\S]+)$/);
      const w = m ? findWallet(app.wallets, normalizeSlotName(m[1])) : app.wallets.find(x => x.is_primary);
      if (!w || w.has_signer === false) invalid('choose a signing wallet from /wallets');
      return wallet.sign(w, m ? m[2].trim() : rest.trim() || undefined);
    }
    if (cmd === 'approve' || cmd === 'reject') {
      const m = rest.match(/^#?(\d+)(?:\s+([\s\S]+))?$/);
      if (!m) return open('approvals');
      const p = app.approvals.find(x => x.id === Number(m[1]));
      if (!p) invalid('request #' + m[1] + ' not found. open approvals (tab 7) to see the queue.');
      open('approvals', p.id);
      return wallet.review(p, cmd === 'reject' ? 'reject' : 'review', m[2]?.trim() || 'rejected by owner');
    }
    if (cmd === 'chat' && /^sync(?:\s|$)/i.test(rest)) return ui.chatSyncMenu(rest.replace(/^sync\s*/i, ''));
    if (cmd === 'copy') {
      const all = rest.trim().toLowerCase() === 'all';
      if (!app.feed.length) return notify('no chat messages to copy', true);
      const transcript = () => app.feed.map(m => m.kind + ': ' + clean(m.text, true)).join('\n\n');
      const text = all ? transcript() : clean(ui.replies().at(-1)?.text || '', true).trim();
      if (!text) return notify('no reply to copy (use /copy all for full chat)', true);
      const res = (ui.copyText || copyTextToClipboard)(text);
      if (!res.ok) return notify(res.error || 'could not copy chat', true);
      return notify('copied ' + (all ? app.feed.length + ' chat messages' : 'last reply') + ' to clipboard');
    }
    if (cmd === 'onchain' || (app.customAgents || []).some(a => a.id === cmd))
      invalid('use @' + cmd + ' to talk to an agent (/ is for octra commands only)');
    const agentSlash = resolveAgentId(cmd, false);
    if (AGENT_IDS.includes(agentSlash))
      invalid(`use @${ws.handle(agentSlash)} to talk to ${ws.agentName(agentSlash)} (/ is for octra commands only)`);
    if (rest) invalid('unexpected arguments. open /help or choose a command with /');
    if (cmd === 'balances') return wallet.checkBalances();
    if (cmd === 'chat') return ui.previewChat?.();
    if (cmd === 'secret') return wallet.saveSecret();
    if (cmd === 'refresh') return refresh(true);
    if (cmd === 'clear' || cmd === 'new') return ui.clearChat({ quick: cmd === 'new' });
    if (cmd === 'help') {
      const guide = ws.commands.map(o => [o.label, o.hint]);
      return info('octra cli · guide', 'use @ for agents and / for octra commands.', guide);
    }
    if (cmd === 'lock') return ui.lock();
    if (['exit', 'quit', 'q'].includes(cmd)) return ui.quit();
    invalid('unknown command. type / to browse commands');
  }
  async function submit(line) {
    if (app.workspaceMode === 'local' && (app.backupJob?.status === 'complete' || app.backupNeedsCutover)) {
      const cmd = line.startsWith('/') ? line.slice(1).split(/\s+/)[0].toLowerCase() : '';
      if (!['quit', 'exit', 'q', 'lock', 'help'].includes(cmd))
        return ui.promptBackupCutover ? ui.promptBackupCutover() : ui.upgradeToCircle();
    }
    if (line.startsWith('/')) return slash(line);
    if (line.startsWith('@')) {
      const [, name, prompt = ''] = line.match(/^@(\S+)(?:\s+([\s\S]+))?$/) || [];
      const low = (name || '').toLowerCase();
      const local = ['local', 'private', 'ollama'].includes(low);
      if (local || low === 'onchain') {
        if (prompt) return (noSecret(prompt), local ? ui.runLocalPrompt(prompt) : ui.runComputePrompt(prompt));
        if (local ? app.localModel : app.computeModel) return ui.setDefault(local ? 'local' : 'onchain');
        return local ? ui.localMenu() : ui.computeModelMenu();
      }
      const custom = app.customAgents.find(a => a.id === low);
      const id = custom?.id || resolveAgentId(name);
      if (!prompt) {
        const target = custom || app.agents.find(a => a.id === id);
        if (!target?.authenticated)
          return (open('agents', id), notify(target ? ws.agentState(target) : 'choose an agent in the agents tab', true));
        return (ui.setDefault(id), open('home'));
      }
      return ui.runAgent(id, prompt, null, { draft: line });
    }
    noSecret(line);
    const id = ws.defaultAgent(app);
    if (id === 'local') return ui.runLocalPrompt(line);
    if (id === 'onchain') return ui.runComputePrompt(line);
    if (id) return ui.runAgent(id, line);
    return (open('agents'), notify('choose an agent in the agents tab or set up a model with /model local', true));
  }
  return { submit };
}
