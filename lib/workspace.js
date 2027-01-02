import { isPresent, computeReceipt } from './ui-helpers.js';
import { commands, agentRecord, getWalletCache, formatCompactBalance } from './workspace-state.js';
import { clean } from './terminal.js';
import { resolveAgentId, agentDisplayName } from './agent-names.js';
export const sections = ['home', 'wallets', 'agents', 'handoffs', 'memory', 'secrets', 'approvals', 'settings'];
const add = { wallets: 'add wallet', agents: 'add your own (advanced)' };
export const newActions = { ...add, handoffs: 'new handoff', memory: 'new note', secrets: 'new secret' };
export const creation = ({ tab, loading, errors }) => !loading && !errors[tab] && newActions[tab];
export const [handle, connected] = [id => (id === 'agy' ? 'antigravity' : id), a => a.authenticated && a.wired];
export function agentState(a) {
  if (a.comingSoon) return a.installed ? 'preview' : 'coming soon';
  if (a.modelRoute) return a.installed ? 'configured' : 'set up';
  if (a.checking && !a.custom) return 'checking';
  if (!a.installed) return 'not installed';
  if (a.custom) return 'custom';
  if (!a.authenticated) return 'sign in';
  return a.wired ? 'connected' : 'needs setup';
}
function settingsItems(app) {
  const [local, s, net] = [app.workspaceMode === 'local', app.settings || {}, app.network || 'mainnet'];
  const [ttl, ep, jobState] = [s.session_ttl_sec ?? 1800, app.status?.meta?.key_epoch || 1, app.backupJob?.status];
  const row = (id, label, value, description, action, details = {}) => ({ id, label, value, description, action, details });
  const netAction = local ? 'press enter to switch between mainnet and devnet' : 'press enter for network options';
  const netDesc = local
    ? 'switches this local workspace between octra mainnet (real OCT) and devnet (test OCT) live.'
    : 'this encrypted circle is deployed on ' + net + '. you can also change the default network for new workspaces.';
  const netMode = local ? 'local workspace (switches live)' : 'encrypted circle (deployed on ' + net + ')';
  const backupVal =
    jobState === 'running' || jobState === 'paused' ? jobState : jobState === 'complete' ? 'complete' : 'local only';
  const backupDesc =
    jobState === 'complete'
      ? 'backup verified and archived on this device. open your encrypted octra circle to continue.'
      : 'encrypts this local workspace on your device and backs it up to an octra circle for multi-device sync, teammates, and durable handoffs.';
  const backupAct =
    jobState === 'complete'
      ? 'press enter or run /backup to open your encrypted circle'
      : 'press enter or run /backup to review privacy and back up';
  const backupDetails = {
    privacy: 'encrypted on this device (AES-256-GCM and 128 MiB scrypt) before upload',
    ...(app.backupJob?.circleId ? { 'deployed circle': app.backupJob.circleId } : {})
  };
  const agentVal = app.activeAgent ? agentName(app.activeAgent, app.customAgents) : 'none';
  const localVal = app.localModel?.model || app.localModel?.label || 'not set';
  const recDesc = local
    ? 'exports or verifies a point-in-time encrypted .octra.json backup file stored on this device.'
    : 'exports or verifies an encrypted .octra.json recovery file without storing your workspace password.';
  return [
    row('network', 'network', net, netDesc, netAction, { 'default network': s.default_network || 'mainnet', mode: netMode }),
    local && row('backup_circle', 'back up to encrypted circle', backupVal, backupDesc, backupAct, backupDetails),
    row('recovery', local ? 'local backup file' : 'recovery file', '', recDesc, 'press enter to export or verify backup'),
    row(
      'workspace',
      'switch workspace',
      app.workspace || (local ? 'local' : 'circle'),
      'switches to another local workspace or encrypted circle registered on this device. active folder grants reset on switch.',
      'press enter to switch workspaces',
      { workspace: app.workspaceId || app.status?.circle_id || '', mode: local ? 'local' : 'circle' }
    ),
    row(
      'default_agent',
      'default agent',
      agentVal,
      'chooses which connected AI agent receives plain messages typed in home chat without an @mention.',
      'press enter to switch the active agent in-flight'
    ),
    row(
      'local_model',
      'local model',
      localVal,
      'configures a local OpenAI-compatible model endpoint (such as Ollama or llama.cpp) for @local chat.',
      'press enter to configure or change your @local endpoint'
    ),
    row(
      'mouse',
      'mouse scrolling',
      app.mouse ? 'on' : 'off',
      'when off, dragging selects text natively for copy. when on, mouse wheel scrolls panels and clicks select tabs.',
      'press enter or ctrl+t to toggle mouse scrolling vs text select'
    ),
    row(
      'overview',
      'home overview',
      app.showOverview ? 'on' : 'off',
      'shows or hides the side wallets, agents, handoffs, and memory panels on the home tab.',
      'press enter or ctrl+o to toggle home overview panels'
    ),
    row(
      'ttl',
      'session timeout',
      ttl + 's',
      'sets how long the unlocked background agent daemon stays active before locking automatically (60 to 86400 seconds).',
      'press enter to set unlocked daemon timeout (60-86400s)'
    ),
    row(
      'ephemeral',
      'ephemeral chat',
      app.ephemeralChat ? 'on' : 'off',
      'keeps chat turns in memory only and removes the local chat history file on this device.',
      'press enter to toggle memory-only chat'
    ),
    !local &&
      row(
        'upgrade',
        'upgrade circle program',
        '',
        'checks whether a newer circle WASM program is bundled and lets the circle owner upgrade onchain in place.',
        'press enter to check for circle program updates'
      ),
    !local &&
      row(
        'members',
        'circle members',
        '',
        'lists active and revoked member addresses and roles authorized on this encrypted circle.',
        'press enter to view circle members'
      ),
    row(
      'password',
      'change password',
      '',
      're-wraps your workspace encryption keys and primary wallet vault under a new password. export a fresh backup afterward.',
      'press enter to change workspace password'
    ),
    row(
      'rotate',
      'rotate key',
      'ep' + ep,
      local
        ? 'advances the local workspace encryption key epoch so future encrypted writes use a fresh key.'
        : 'advances the workspace encryption key epoch so future encrypted writes use a fresh key, optionally revoking a member.',
      'press enter to rotate workspace encryption key'
    ),
    !local &&
      row(
        'reset_devices',
        'reset chat on all devices',
        '',
        'writes a signed cross-device chat reset marker to the circle so other synced devices start a clean chat window.',
        'press enter to write a cross-device chat reset marker'
      ),
    row(
      'reset',
      'reset preferences',
      '',
      'restores display preferences (mouse, home overview, timeout, default network, and chat mode) without clearing configured models.',
      'press enter to reset display preferences to defaults'
    ),
    row(
      'exit_workspace',
      'exit workspace',
      '',
      'stops active agent runs, locks the background session daemon, and returns to the workspaces launcher.',
      'press enter to lock session and return to workspaces list'
    ),
    row(
      'lock',
      'lock session and quit',
      '',
      'locks the background agent daemon, wipes unlocked keys from memory, and exits octra cli.',
      'press enter to lock the agent daemon and exit'
    )
  ].filter(Boolean);
}
export function sectionItems(app, tab = app.tab) {
  if (tab === 'settings') return settingsItems(app);
  if (tab !== 'agents') return app[tab];
  const route = (id, model) => agentRecord(id, !!model, { modelRoute: true, comingSoon: id === 'onchain' });
  return [route('local', app.localModel), ...app.agents, ...(app.customAgents || []), route('onchain', app.computeModel)];
}
export const readyAgents = app => sectionItems(app, 'agents').flatMap(a => (a.authenticated ? [a.id] : []));
export const defaultAgent = app => app.activeAgent || (app.localModel ? 'local' : app.computeModel ? 'onchain' : '');
export function encryptedBalanceLabel(s) {
  if (isPresent(s?.encrypted_balance)) return clean(s.encrypted_balance) + ' OCT';
  if (s?.encrypted_status === 'pvac_locked') return 'active (pvac)';
  return s?.encrypted_status === 'zero' ? '0 OCT' : 'unavailable';
}
export const encryptedBalanceText = app => (app.status ? 'enc ' + encryptedBalanceLabel(app.status) : '');
export const current = (app, tab = app.tab) => sectionItems(app, tab)?.[app.cursor[tab] || 0];
export const indexOfItem = (app, tab, id) => sectionItems(app, tab).findIndex(o => itemId(tab, o) === id);
export const itemId = (tab, o) => o && (tab === 'memory' ? o.slot : tab === 'handoffs' ? o.hid : (o.id ?? o.name));
export const pending = app => app.approvals.filter(p => p.status === 'pending');
export const handoffStatus = h => (h.status === 'claimed' && h.lease_expired ? 'claim expired' : h.status);
export function relatedRequests(app, tab = app.tab, item = current(app)) {
  if (!item || item.locked) return [];
  if (tab === 'agents') return pending(app).filter(p => resolveAgentId(p.agent, false) === item.id);
  return tab === 'wallets' ? pending(app).filter(p => p.wallet === item.name) : [];
}
export const openWork = app =>
  app.handoffs.filter(h => !h.locked && (h.status === 'open' || (h.status === 'claimed' && h.lease_expired)));
export const tokenRow = t => [t.symbol || t.mint || t.contract, tokenAmount(t)];
export const tokenTitle = data => (data.unavailable_programs?.length ? 'partial token balances' : 'tokens');
const tokenAmount = token => token.amount ?? String(token.amount_raw) + ' raw units';
export function balance(app, w) {
  if (w.is_primary && isPresent(app.status?.balance)) return formatCompactBalance(app.status.balance, 'OCT');
  const result = getWalletCache(app, app.balances, w);
  return isPresent(result?.balance) ? formatCompactBalance(result.balance, result.unit, result.balance_raw) : '';
}
export function walletNetwork(app, w) {
  if (!w) return '';
  if (w.is_primary && (app?.network || app?.status?.network) === 'devnet') return 'octra devnet';
  return chainName(w.chain);
}
export function describe(app, tab, o) {
  const name = id => agentName(id, app.customAgents);
  if (tab === 'agents') return [name(o.id), app.runs.has(o.id) ? 'working' : agentState(o)];
  if (tab === 'handoffs') return [o.title || 'handoff #' + o.hid, name(o.to_agent) + ' / ' + handoffStatus(o)];
  if (tab === 'memory') return [o.title || o.slot, o.slot];
  if (tab === 'wallets')
    return [o.name, o.locked ? 'locked' : [walletNetwork(app, o), balance(app, o)].filter(Boolean).join('  ')];
  if (tab === 'secrets') return [o.name, o.policy];
  if (tab === 'approvals') return ['#' + o.id + '  ' + proposalTitle(o), name(o.agent) + ' / ' + o.status];
  if (tab === 'settings') return [o.label, o.value];
}
export function jumpList(app) {
  const q = app.input.text;
  if (app.tab !== 'home' || !q || app.historyPos >= 0) return [];
  const needle = q.toLowerCase();
  if (q[0] === '@' && !/\s/.test(q)) {
    const shortcuts = { local: ['@private', '@ollama'], agy: ['@agy', '@gemini'] };
    const [local, model] = [app.localModel, app.computeModel];
    const onchain = model ? (model.label || model.circle_id.slice(0, 14)) + ' (preview)' : 'coming soon (devnet preview)';
    const special = { local: local?.label || local?.model || 'set up with /model local', onchain };
    const agentChoices = sectionItems(app, 'agents').map(a => {
      const { id: agent } = a;
      const hint = (app.activeAgent === agent ? 'active / ' : '') + (a.modelRoute ? special[agent] : agentState(a));
      return { label: '@' + handle(agent), hint, agent, aliases: Object.hasOwn(shortcuts, agent) ? shortcuts[agent] : [] };
    });
    return agentChoices.filter(a => a.label.startsWith(needle) || a.aliases.some(al => al.startsWith(needle)));
  }
  if (q[0] !== '/') return [];
  return commands.filter(c => c.label.startsWith(needle)).sort((a, b) => Number(b.label === needle) - Number(a.label === needle));
}
export function findItems(app, query) {
  const q = query.toLowerCase().trim();
  const words = q ? q.split(/\s+/) : [];
  const items = [...commands];
  for (const tab of sections.slice(1))
    sectionItems(app, tab).forEach((o, index) => {
      const [name, hint] = describe(app, tab, o);
      items.push({ label: clean(name), hint: tab + ' / ' + clean(hint), tab, index, id: itemId(tab, o) });
    });
  const first = words[0] || '';
  const scored = [];
  for (const item of items) {
    const low = item.label.toLowerCase();
    const hay = low + ' ' + String(item.hint || '').toLowerCase();
    if (words.length && !words.every(w => hay.includes(w))) continue;
    const name = low.startsWith('/') ? low.slice(1) : low;
    scored.push({ item, rank: name === q ? 0 : name.startsWith(first) ? 1 : 2 });
  }
  return scored.sort((a, b) => a.rank - b.rank).map(x => x.item);
}
export function nextAction(app) {
  const [p, h] = [pending(app), openWork(app)];
  const show = (tab, action, title, detail, item) => ({ tab, action, title, detail, item });
  if (p.length) {
    const [item, title] = [p[0], p.length === 1 ? '1 request to review' : p.length + ' requests to review'];
    const detail = [agentName(item.agent), proposalTitle(item), item.wallet].join(' / ');
    return show('approvals', 'view request', title, detail, item);
  }
  if (h.length) {
    const title = h.length + ' open handoff' + (h.length === 1 ? '' : 's');
    return show('handoffs', 'open handoff', title, agentName(h[0].to_agent) + ' / ' + h[0].title, h[0]);
  }
  if (app.loading)
    return show(
      'agents',
      'view agents',
      'opening your workspace',
      app.workspaceMode === 'local' ? 'reading local workspace' : 'reading the circle'
    );
  if (app.errors.approvals) return show('approvals', 'view session', 'agent session unavailable', app.errors.approvals);
  if (app.errors.status) return show('wallets', 'view status', 'workspace status incomplete', app.errors.status);
  if (!readyAgents(app).length)
    return show('agents', 'view agents', 'choose your first agent', 'connect an agent or use /model local.');
  return { ...show('handoffs', 'choose agent', 'new handoff', 'assign a task and link a note.'), create: true };
}
export function promptRoute(app) {
  const q = app.input.text.trim();
  if (q.startsWith('/')) return 'octra';
  if (q.startsWith('@')) {
    const selected = jumpList(app)[app.match];
    if (selected?.agent) return agentName(selected.agent, app.customAgents);
    const target = q.split(/\s/)[0].slice(1).toLowerCase();
    if (['local', 'private', 'ollama'].includes(target)) return 'local';
    const custom = app.customAgents?.find(a => a.id === target);
    return agentName(custom?.id || resolveAgentId(target, false), app.customAgents) || 'agent';
  }
  const id = defaultAgent(app);
  return id ? agentName(id, app.customAgents) : 'octra';
}
export {
  createWorkspace,
  preferCircleOnlyAgent,
  demoWorkspace,
  commands,
  parseEnvValues,
  policies,
  walletCacheKey,
  getWalletCache,
  setWalletCache,
  invalidateWalletCaches,
  claimBalanceReq,
  commitWalletBalance,
  formatCompactBalance,
  walletCompactNetwork
} from './workspace-state.js';
const octra = { octra: 'octra mainnet', 'octra-devnet': 'octra devnet' };
const evm = { evm: 'ethereum mainnet', base: 'base', arbitrum: 'arbitrum one', sepolia: 'ethereum sepolia' };
export const names = { ...octra, ...evm, solana: 'solana mainnet', 'solana-devnet': 'solana devnet', btc: 'bitcoin' };
export const chainName = id => (id === 'ethereum' ? 'ethereum mainnet' : names[id] || clean(id));
export const agentName = (id, customAgents = []) => {
  if (id === 'any' || id === 'onchain' || id === 'local')
    return { any: 'any agent', onchain: 'octra private', local: 'local' }[id];
  const custom = Array.isArray(customAgents) ? customAgents.find(a => a.id === id) : null;
  return custom ? custom.label || custom.name || id : agentDisplayName(id);
};
export function proposalTitle(p) {
  if (p.kind === 'sign') return 'sign message';
  if (p.kind === 'compute') return 'compute ' + (p.prepared?.method_name || 'circle');
  if (p.kind === 'privacy') {
    const { op = 'privacy', amount, output_id, refresh } = p.prepared || {};
    if (op === 'key_switch') return refresh ? 'refresh PVAC balance' : 'register PVAC key';
    if (op === 'claim') return 'claim stealth' + (output_id ? ' #' + output_id : '');
    return op + (amount ? ' ' + amount + ' OCT' : '');
  }
  const tx = p.prepared || {};
  if (tx.method) return 'call ' + tx.method;
  if (tx.tx_b64) return 'serialized transaction';
  return (tx.data && tx.data !== '0x' ? 'contract call' : 'send') + (tx.amount ? ' ' + tx.amount + ' ' + (tx.unit || '') : '');
}
export function reviewFields(p) {
  const tx = p.prepared || {};
  const balanceOnly = tx.family === 'octra' || (tx.family === 'solana' && !tx.tx_b64);
  const network = chainName(p.chain || tx.chain);
  const rows = Object.entries({ request: clean(proposalTitle(p)), wallet: p.wallet, network, from: p.address || tx.from });
  if (p.kind === 'sign') rows.push(['message', JSON.stringify(p.message)]);
  else if (p.kind === 'compute') {
    rows.push(['circle', tx.circle_id], ['method', tx.method_name], ['arguments', tx.params_json]);
    const roots = 'graph_root model_root program_root executor_root';
    const limits = 'unit_price fee_cap max_quote fuel_limit guest_bytes memory_bytes';
    for (const k of (roots + ' ' + limits).split(' ')) rows.push([k.replaceAll('_', ' '), tx[k]]);
    rows.push(['max output', tx.max_output_bytes], ['pinned set', tx.expected_validator_set_hash]);
  } else if (p.kind === 'privacy') {
    const [amount, resolved] = [tx.amount && tx.amount + ' OCT', tx.recipient_resolved];
    const details = {
      operation: tx.op,
      to: tx.to,
      resolved,
      amount,
      'output ID': tx.output_id ? '#' + tx.output_id : '',
      'from epoch': tx.from_epoch ? String(tx.from_epoch) : '',
      refresh: tx.refresh ? 'yes (re-encrypt balance)' : '',
      'public balance': tx.public_balance,
      'encrypted balance': tx.encrypted_balance,
      'PVAC key': tx.pvac_key_status,
      'fee estimate': tx.estimated_fee
    };
    rows.push(...Object.entries(details));
  } else {
    const { to, method, data, tx_b64: payload, simulation_ok: ok } = tx;
    const [amount, resolved] = [tx.amount && [tx.amount, tx.unit].filter(Boolean).join(' '), tx.recipient_resolved];
    const transfer = { 'chain ID': tx.chain_id, to, amount, 'fee estimate': tx.estimated_fee, method, resolved };
    const call = { arguments: method && JSON.stringify(tx.params || []), 'call data': data && data !== '0x' ? data : '' };
    const encoding = payload && 'serialized transaction. recipient and amount are not decoded.';
    const result = ok === true ? 'passed' : ok === false ? 'failed' : 'unavailable';
    const check = { [balanceOnly ? 'funds check' : 'simulation']: result, details: tx.simulation_output };
    rows.push(...Object.entries({ ...transfer, ...call, encoding, payload, ...check }));
  }
  const r = p.result;
  if (r && p.kind === 'compute') rows.push(...computeReceipt(r), ['output', r.text]);
  else if (r) {
    if (r.key_switch_tx) rows.push(['key switch', r.key_switch_tx]);
    if (Array.isArray(r.claimed)) rows.push(['claimed', r.claimed.length + ' output' + (r.claimed.length === 1 ? '' : 's')]);
    rows.push(['receipt', r.tx_hash || r.signature || r.signature_b58]);
  }
  if (p.error) rows.push(['error', p.error]);
  if (p.agent) rows.push(['agent', clean(agentName(p.agent)).replace(/\s+/g, ' ').slice(0, 48)]);
  if (p.reason) rows.push(['reason', clean(p.reason).replace(/\s+/g, ' ').slice(0, 256)]);
  const visible = rows.filter(([, value]) => isPresent(value) && value !== '');
  return visible.map(([label, value]) => [label, typeof value === 'string' ? value : JSON.stringify(value)]);
}
export const agentAccess = ({ customAgents, folderGrant, unrestrictedAgents, workspaceMode }, agentId) => ({
  agentId,
  customAgents,
  folderGrant,
  allowUnrestricted: unrestrictedAgents?.has(agentId),
  workspaceMode
});
