import { ValidationError } from './errors.js';
import { EXPECTED_WASM_VERSION } from './agent-names.js';
import { clean, width, pad, field } from './terminal.js';
import { loadActiveAgent, loadHandoffReviews, isEphemeralChat } from './session.js';
import { loadCustomAgents, inspectCustomAgent } from './custom-agents.js';
import { AGENT_IDS, resolveAgentId } from './agent-names.js';
import { adapterAccessPolicy } from './access.js';
import { getAgentModel, shortModelName } from './models.js';
import { DEFAULT_SETTINGS } from './settings-schema.js';
export function createWorkspace(opts = {}) {
  const { network = '', workspace = '', version = '', circleId = '', activeAgent = '', primary = null, privacyClass = '' } = opts;
  const { computeModel = null, localModel = null, feed = [], demo = false, workspaceMode = 'circle', workspaceId = '' } = opts;
  const wsId = workspaceId || circleId || '';
  const initialFeed = Array.isArray(feed) ? feed : [];
  const customAgents = demo ? [] : loadCustomAgents().map(inspectCustomAgent);
  const saved = activeAgent || (wsId ? loadActiveAgent(wsId) : '') || opts.settings?.default_agent || '';
  const isCustom = customAgents.some(a => a.id === saved);
  const known = saved === 'onchain' ? computeModel : saved === 'local' ? localModel : AGENT_IDS.includes(saved) || isCustom;
  const active = known ? saved : lastAgentFromFeed(initialFeed, computeModel, localModel);
  const keys = 'runs details balances tokens txHistory contextUsage balanceReqSeq balanceReqCommitted'.split(' ');
  const stores = { ...Object.fromEntries(keys.map(k => [k, new Map()])), errors: {}, loading: true };
  const showOverview = opts.showOverview ?? true;
  const nav = { tab: 'home', cursor: {}, scroll: 0, showOverview, dialog: null, toast: null, busy: '', spin: 0 };
  const inputs = { input: field(), history: [], historyPos: -1, draft: '', match: 0, feed: initialFeed };
  const identity = {
    demo,
    workspaceMode,
    workspaceId: wsId,
    network,
    workspace,
    version,
    privacyClass,
    activeAgent: active,
    computeModel,
    localModel,
    settings: opts.settings || { ...DEFAULT_SETTINGS },
    localBackupTipShown: false,
    octPriceUsd: null,
    backupJob: null,
    backupNeedsCutover: false
  };
  const agents = AGENT_IDS.map(id => ({ id, checking: true }));
  const data = { agents, customAgents, memory: [], handoffs: [], wallets: primary ? [primary] : [], secrets: [], approvals: [] };
  const runnerStatus = { state: 'unknown', label: 'runner status unknown', detail: '', installedIds: [] };
  const jobs = { routines: [], stealthOutputs: [], submitted: [], runnerStatus, focusHandoff: null, status: null, session: null };
  const grants = { folderGrant: null, unrestrictedAgents: new Set(), fileWarnedProviders: new Set() };
  const chatSyncStatus = { mode: 'device', badge: 'this device', queued: 0, paused: false };
  const chat = { ephemeralChat: !demo && isEphemeralChat(), pendingResetTx: null, chatSession: null, chatGen: 0, chatSync: null };
  const handoffReviews = !demo && wsId ? loadHandoffReviews(wsId) : {};
  return { ...stores, ...nav, ...inputs, ...identity, ...data, ...jobs, ...grants, ...chat, chatSyncStatus, handoffReviews };
}
export function resetChatState(app, feed = []) {
  app.contextUsage.clear();
  const chatGen = (app.chatGen || 0) + 1;
  Object.assign(app, { chatGen, feed, history: [], historyPos: -1, draft: '', scroll: 0, newLines: false, focusHandoff: null });
}
export function preferCircleOnlyAgent(records = [], customAgents = [], localModel = null, computeModel = null) {
  if (localModel) return 'local';
  const available = [...records, ...customAgents].filter(a => a?.authenticated);
  const enforced = available.filter(a => adapterAccessPolicy(a.id, customAgents).circleOnlySupported);
  const best = enforced.find(a => a.wired) || enforced[0] || available.find(a => a.wired) || available[0];
  return best?.id || (computeModel ? 'onchain' : '');
}
const CMD_PAIRS = [
  'activity|see recent workspace records and handoffs;agent|choose the active agent',
  'agents|manage connected, local, or custom agents;approvals|review pending wallet and compute requests',
  'approve|review and approve a pending request by ID;ask|leave a question for a teammate',
  'backup|back up your local workspace to an encrypted octra circle;balances|check public, encrypted, and cross-chain balances;capacity|see workspace storage and expansion options',
  'chat|preview what goes now and what tools can fetch later;chat sync|configure encrypted onchain group chat sync, cap, and status',
  'checkout|open shared markdown in a local git checkout;claim|scan and claim incoming stealth OCT transfers',
  'clear|clear chat on this device (free, 0 OCT);compute|run an onchain resource compute job (devnet preview)',
  'copy|copy the last reply (or /copy all for chat) to clipboard;cron|manage routines and check runner status',
  'dashboard|show pending questions, tasks and jobs;decision|log a durable decision to memory/decisions',
  'decrypt|decrypt encrypted OCT back to public balance;deep-reflect|search past circles for sources and evidence',
  'dir|attach or detach a local folder (read-only 1 turn default);do|run a natural-language octra intent;docs|sync, search, or read official octra docs (diff cache)',
  'encrypt|encrypt public OCT into private PVAC balance;fund|show receiving address and funding options',
  'handoffs|see, run, and review assigned jobs;handoffs import|preview one markdown handoff before saving',
  'handoffs new|create and optionally run a new handoff;help|keys, commands, and octra prompt examples',
  'history|view transaction history for a wallet;local|send a prompt to your @local model or configure it;lock|lock the agent session and quit',
  'make|turn a selected agent reply into an encrypted handoff;memory|browse encrypted workspace notes',
  'memory new|save an encrypted shared or local-only note;model|choose a provider model or set up @local',
  'network|switch between mainnet and devnet;new|start a fresh local chat on this device (free, 0 OCT);playbook|view or sync the shared agents.md playbook',
  'quest|start an exploration and track contributions;quit|leave the agent session running',
  'receive|show receiving address and network;records|find, save and exchange work in your workspace',
  'recovery|export or verify your recovery file (.octra.json);reflect|record a decision, finding or pattern',
  'refresh|reload the workspace;reject|reject a pending request by ID',
  'reset-devices|write a circle chat reset marker for all devices (paid tx);resume|see last decision, open jobs, claimer, and evidence',
  'secret|store a secret in a masked field;secret env|store an environment bundle',
  'secrets|view vault access policies;send|guided transfer (address, .eth, .sol, amount)',
  'settings|switch network, preferences, backup, and security;sign|sign a message with a wallet',
  'stealth|send a private stealth OCT transfer;todo|save a task hidden from cloud agents',
  `upgrade|check circle WASM version and upgrade to ${EXPECTED_WASM_VERSION} in place;upgrade-to-circle|alias for /backup (back up to an encrypted circle)`,
  'wallet import|import a signing key;wallet new|generate a wallet',
  'wallet watch|watch an address;wallets|view addresses, balances, and tx history;workspace|switch between local and circle workspaces'
];
export const commands = CMD_PAIRS.flatMap(row => row.split(';')).map(entry => {
  const [cmd, hint] = entry.split('|');
  return { cmd, label: '/' + cmd, hint };
});
export function lastAgentFromFeed(feed, computeModel, localModel) {
  const resolveKind = raw => {
    if (!raw || raw === 'you' || raw === 'error' || raw === 'octra') return '';
    if (raw === 'octra compute') return computeModel ? 'onchain' : '';
    if (raw === 'local' || raw.startsWith('local ')) return localModel ? 'local' : '';
    const id = resolveAgentId(raw, false);
    return AGENT_IDS.includes(id) ? id : '';
  };
  for (const self of [true, false])
    for (const kind of feed.map(m => String(m?.kind || '').trim()).reverse()) {
      if (kind.startsWith('you / ') !== self) continue;
      const id = resolveKind(self ? kind.slice(6).trim() : kind);
      if (id) return id;
    }
  return '';
}
export const agentRecord = (id, ok, extra) => ({ id, installed: ok, authenticated: ok, wired: ok, ...extra });
export function demoWorkspace(version) {
  const app = createWorkspace({ version, network: 'devnet', workspace: 'personal', demo: true });
  const [address, chain] = ['octdemoprimaryaddressforofflinepreviewonly', 'octra-devnet'];
  const primary = { name: 'octra', chain, address, is_primary: true, has_signer: true };
  const studio = { name: 'studio', chain: 'base', has_signer: true, address: '0x0123456789abcdef0123456789abcdef01234567' };
  const treasury = { name: 'treasury', chain: 'solana', has_signer: false, address: 'So1anaDemoAddressForPreviewOn1y' };
  const bal = { balance: '38.24', encrypted_balance: '0', encrypted_status: 'zero' };
  const status = { ...bal, handle: 'owner', circle_id: 'octPreviewCircle', address };
  app.status = status;
  const confirmed = { unit: 'OCT', status: 'confirmed', direction: 'out' };
  const tx = (c, amount, op, epoch) => ({ hash: c.repeat(64), amount, op, epoch, ...confirmed });
  const hist = (w, url, txs) =>
    setWalletCache(app, app.txHistory, w, { source: 'preview', explorer_url: url, transactions: txs });
  const ethTx = { hash: 'c'.repeat(64), amount: '0.425', unit: 'ETH', direction: 'in', block: 26739056, status: 'confirmed' };
  const solTx = { hash: '445yTAAk' + 'a'.repeat(80), direction: 'tx', slot: 487658696, status: 'finalized' };
  const transfers = [tx('a', '1.5', 'standard', 2187900), tx('b', '0', 'circle_call', 2187880)];
  hist(primary, 'https://devnet.octrascan.io/address.html?addr=' + address, transfers);
  hist(studio, 'https://basescan.org/address/' + studio.address, [ethTx]);
  hist(treasury, 'https://explorer.solana.com/address/' + treasury.address, [solTx]);
  setWalletCache(app, app.balances, studio, { balance: '0.425', unit: 'ETH' });
  setWalletCache(app, app.balances, treasury, { balance: '86.02', unit: 'SOL' });
  const defaults = { from_agent: 'owner', priority: 'normal' };
  const job = (hid, to_agent, title, status, summary, x) => ({ hid, ...defaults, to_agent, title, status, summary, ...x });
  const note = (cid, slot, title, body, pinned = true) => ({ cid, slot, title, pinned, rev: cid, body });
  const sim = { family: 'octra', simulation_ok: true, simulation_output: 'sample balance covers the amount and fee' };
  const to = 'octDemoStagingAddressForOfflinePreviewOnly';
  const prepared = { amount: '2.5', unit: 'OCT', to, estimated_fee: '~0.001 OCT', ...sim };
  const timeline = [{ kind: 'claim', agent: 'codex', body: 'running withdrawal authorization tests on the tip jar.' }];
  const j12Meta = { from_agent: 'claude', priority: 'high', notes: 1, ctx_slots: ['release/checklist'], timeline };
  const j12 = job(12, 'codex', 'test tip jar withdrawal guard', 'claimed', 'verify non-owner withdrawal fails cleanly.', j12Meta);
  const j10Res = { agent: 'claude', summary: 'drafted release notes covering handoffs and circle-only defaults.' };
  const j10 = job(10, 'claude', 'draft release notes', 'done', 'drafted release notes.', { result: j10Res });
  const detail = 'saved schedules wait for a connected runner.';
  const runnerStatus = { state: 'none', label: 'no runner connected', detail, installedIds: [] };
  const agents = AGENT_IDS.map((id, i) => agentRecord(id, i !== 2, { wire_mode: id === 'kimi' ? 'skill+cli' : 'mcp' }));
  const secrets = [
    { name: 'deploy_token', policy: 'env-only', description: 'staging releases', rev: 3 },
    { name: 'recovery-note', policy: 'owner-only', description: 'workspace recovery instructions', rev: 1 }
  ];
  const memory = [
    note(1, 'memory/charter', 'workspace operating charter', 'use /chat sync for encrypted chat across devices.'),
    note(2, 'memory/decisions', 'decision log', '- 2026-12-30: keep chat local and use resume work.', false),
    note(3, 'release/checklist', 'release checklist', 'run the offline suite on a clean install.')
  ];
  const p8 = { id: 8, kind: 'tx', agent: 'codex', wallet: 'octra', chain, address, status: 'pending', prepared };
  const p7 = { id: 7, kind: 'sign', agent: 'claude', wallet: 'studio', chain: 'base', status: 'rejected' };
  const reason = 'fund the staging wallet for a release rehearsal.';
  const approvals = [Object.assign(p8, { reason }), Object.assign(p7, { message: 'confirm access to the studio preview.' })];
  const handoffs = [j12, job(11, 'agy', 'update the quickstart', 'open', 'show the shortest path to a shared note.'), j10];
  const wallets = [primary, studio, treasury];
  const core = { loading: false, activeAgent: 'claude', privacyClass: 'scoped', status, session: { unlocked: true } };
  return Object.assign(app, core, { agents, wallets, secrets, handoffs, memory, approvals, runnerStatus });
}
export function stateMark(t, a, working = false) {
  if (working) return t.gold(t.half);
  if (a.checking) return t.muted(t.dot);
  if (a.authenticated && a.wired) return t.mint(t.mark);
  return a.installed ? t.gold(t.half) : t.muted(t.star);
}
export function agentBadge(app, t, a) {
  if (app.runs.has(a.id)) return t.gold('working');
  if (a.checking) return t.muted('checking');
  if (a.comingSoon) return a.installed ? t.sky('preview') : t.muted('coming soon');
  if (a.modelRoute && !a.installed) return t.muted('/model local');
  if (!a.installed) return t.muted('install');
  if (!a.authenticated) return t.gold('sign in');
  const m = clean(shortModelName(a.id, getAgentModel(a.id, app)));
  if (app.activeAgent === a.id) return t.gold(m || 'active');
  return a.wired ? t.mint(m || 'ready') : t.sky('chat only');
}
export function walletCacheKey(app, w) {
  if (!w) return '';
  const wsId = app?.workspaceId || app?.status?.workspace_id || app?.status?.circle_id || '';
  const net = app?.network || app?.status?.network || '';
  return [wsId, net, w.chain || '', w.address || '', w.rpc_url || ''].join('|');
}
export function getWalletCache(app, map, w) {
  if (!map || !w) return undefined;
  const key = walletCacheKey(app, w);
  if (key && map.has(key)) return map.get(key);
  if (w.name && map.has(w.name)) {
    const val = map.get(w.name);
    if (val && typeof val === 'object' && val._cacheKey && val._cacheKey !== key) return undefined;
    return val;
  }
  return undefined;
}
export function setWalletCache(app, map, w, value) {
  if (!map || !w) return value;
  const key = walletCacheKey(app, w);
  if (w.name && w.name !== key) map.delete(w.name);
  if (key) map.set(key, value);
  else if (w.name) map.set(w.name, value);
  return value;
}
export function claimBalanceReq(app, w) {
  const key = walletCacheKey(app, w);
  if (!app.balanceReqSeq) app.balanceReqSeq = new Map();
  const reqId = (app.balanceReqSeq.get(key) || 0) + 1;
  app.balanceReqSeq.set(key, reqId);
  return { key, reqId };
}
export function invalidateWalletCaches(app, w) {
  if (!w) return;
  const key = walletCacheKey(app, w);
  for (const map of [app.balances, app.tokens, app.txHistory]) {
    if (!map) continue;
    if (key) map.delete(key);
    if (w.name) map.delete(w.name);
  }
  if (key) {
    if (!app.balanceReqSeq) app.balanceReqSeq = new Map();
    if (!app.balanceReqCommitted) app.balanceReqCommitted = new Map();
    const bump = Math.max(app.balanceReqSeq.get(key) || 0, app.balanceReqCommitted.get(key) || 0) + 1;
    app.balanceReqSeq.set(key, bump);
    app.balanceReqCommitted.set(key, bump);
  }
}
export function commitWalletBalance(app, w, result, req) {
  if (!w || !req) return false;
  if (walletCacheKey(app, w) !== req.key) return false;
  if (!app.balanceReqCommitted) app.balanceReqCommitted = new Map();
  const committed = app.balanceReqCommitted.get(req.key) || 0;
  const latest = app.balanceReqSeq?.get(req.key) || req.reqId;
  if (req.reqId < committed || req.reqId < latest) return false;
  app.balanceReqCommitted.set(req.key, req.reqId);
  setWalletCache(app, app.balances, w, result);
  if (w.is_primary && app.status) {
    if (result?.error) {
      app.status.balance_error = result.error;
      app.status.balance = null;
    } else if (result && result.balance !== null && result.balance !== undefined) {
      app.status.balance = result.balance;
      delete app.status.balance_error;
    }
  }
  return true;
}
const COMPACT_NET = {
  octra: 'oct',
  'octra-devnet': 'oct-dev',
  evm: 'eth',
  ethereum: 'eth',
  sepolia: 'sep',
  base: 'base',
  arbitrum: 'arb',
  solana: 'sol',
  'solana-devnet': 'sol-dev',
  btc: 'btc'
};
export function walletCompactNetwork(app, w) {
  if (!w) return '';
  if (w.is_primary && (app?.network || app?.status?.network) === 'devnet') return 'oct-dev';
  return COMPACT_NET[w.chain] || clean(w.chain || '').slice(0, 8);
}
export function formatCompactBalance(balStr, unit, raw = null) {
  if (balStr === null || balStr === undefined || balStr === '') return '';
  const s = String(balStr).trim();
  const u = unit ? ' ' + unit : '';
  if (s.startsWith('-')) return s + u;
  const num = Number(s);
  if (Number.isFinite(num) && num > 0 && num < 0.000001) return '<0.000001' + u;
  if (raw !== null && raw !== undefined) {
    try {
      if (BigInt(String(raw)) > 0n && num === 0) return '<0.000001' + u;
    } catch (err) {
      if (!(err instanceof SyntaxError) && !(err instanceof RangeError)) throw err;
    }
  }
  return s + u;
}
export function parseEnvValues(value) {
  const entries = [];
  for (const raw of String(value).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) throw new ValidationError('use one NAME=value pair per line');
    entries.push([line.slice(0, eq).trim(), line.slice(eq + 1).trim()]);
  }
  if (!entries.length) throw new ValidationError('add at least one NAME=value pair');
  return Object.fromEntries(entries);
}
export const policies = {
  'owner-only': 'only you can view this value.',
  'env-only': 'pass to a process with octra exec. agents cannot read the value directly.',
  'agent-readable': 'agents can read this value. use only for non-sensitive data.'
};
export const optionStart = (idx, size, total) => Math.max(0, Math.min(idx - Math.floor(size / 2), total - size));
export function optionRows(t, items, idx, w, h) {
  if (h < 1) return [];
  if (!items.length) return [t.muted('no matches')];
  const size = Math.min(items.length, h);
  const start = optionStart(idx, size, items.length);
  return items.slice(start, start + size).map((item, i) => {
    const [on, label] = [i + start === idx, clean(item.label)];
    const lead = on ? t.arrow + ' ' + label : '  ' + (item.danger ? t.rose(label) : label);
    const row = s => (on ? t.focus(pad(t.clip(s, w), w)) : s);
    const n = w - width(lead) - 2;
    if (w >= 54 && item.hint && width(lead) <= 23) return row(pad(lead, 25) + t.muted(t.clip(clean(item.hint), w - 25)));
    return row(n >= 14 && item.hint ? pad(lead, width(lead) + 2) + t.muted(t.clip(clean(item.hint), n)) : t.clip(lead, w));
  });
}
