import { adapterAccessPolicy } from './access.mjs';
import { AGENT_IDS, agentDisplayName, resolveAgentId } from './agent-names.mjs';
import { inspectCustomAgent, loadCustomAgents } from './custom-agents.mjs';
import { isEphemeralChat, loadActiveAgent, loadHandoffReviews } from './session.mjs';
import { field, clean } from './terminal.mjs';

export const sections = ['home', 'wallets', 'agents', 'handoffs', 'memory', 'secrets', 'approvals'];
export const newActions = { wallets: 'add wallet', agents: 'add your own (advanced)', handoffs: 'new handoff', memory: 'new note', secrets: 'new secret' };
export const names = {
  octra: 'octra mainnet', 'octra-devnet': 'octra devnet', evm: 'ethereum', base: 'base',
  arbitrum: 'arbitrum one', sepolia: 'sepolia', solana: 'solana mainnet', 'solana-devnet': 'solana devnet', btc: 'bitcoin'
};
export const chainName = id => names[id] || clean(id);
export const agentName = (id, customAgents = []) => {
  if (id === 'any') return 'any agent';
  if (id === 'onchain') return 'octra private';
  if (id === 'local') return 'local';
  const custom = Array.isArray(customAgents) ? customAgents.find(a => a.id === id) : null;
  if (custom) return custom.label || custom.name || id;
  return agentDisplayName(id);
};
export const handle = id => id === 'agy' ? 'antigravity' : id;
export const connected = a => a.authenticated && a.wired;
export const agentState = a => a.comingSoon ? (a.installed ? 'preview' : 'coming soon')
  : a.modelRoute ? (a.installed ? 'configured' : 'set up')
  : a.custom ? (a.installed ? 'custom' : 'not installed')
  : a.checking ? 'checking' : !a.installed ? 'not installed'
  : !a.authenticated ? 'sign in' : a.wired ? 'connected' : 'needs setup';

export function sectionItems(app, tab = app.tab) {
  if (tab !== 'agents') return app[tab];
  const localItem = {
    id: 'local', modelRoute: true, installed: !!app.localModel, authenticated: !!app.localModel, wired: !!app.localModel
  };
  const onchainItem = {
    id: 'onchain', modelRoute: true, comingSoon: true, installed: !!app.computeModel, authenticated: !!app.computeModel, wired: !!app.computeModel
  };
  return [localItem, ...app.agents, ...(app.customAgents || []), onchainItem];
}

export function readyAgents(app) {
  const list = [];
  for (const a of sectionItems(app, 'agents')) {
    if (a.id === 'local' && app.localModel) list.push('local');
    else if (a.id === 'onchain' && app.computeModel) list.push('onchain');
    else if (!a.modelRoute && a.authenticated) list.push(a.id);
  }
  return list;
}

export function encryptedBalanceLabel(s) {
  if (s?.encrypted_balance != null) return clean(s.encrypted_balance) + ' OCT';
  if (s?.encrypted_status === 'pvac_locked') return 'active (pvac)';
  return s?.encrypted_status === 'zero' ? '0 OCT' : 'unavailable';
}

export function encryptedBalanceText(app) {
  return app.status ? 'enc ' + encryptedBalanceLabel(app.status) : '';
}
export function parseEnvValues(value) {
  const entries = [];
  for (const raw of String(value).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) throw new Error('use one NAME=value pair per line');
    entries.push([line.slice(0, eq).trim(), line.slice(eq + 1).trim()]);
  }
  if (!entries.length) throw new Error('add at least one NAME=value pair');
  return Object.fromEntries(entries);
}

export const policies = {
  'owner-only': 'only you can view this value.',
  'env-only': 'pass to a process with octra exec. agents cannot read the value directly.',
  'agent-readable': 'agents can read this value. use only for non-sensitive data.'
};

export const commands = [
  ['activity', 'see recent circle records and handoffs'],
  ['ask', 'leave a question for a teammate'],
  ['capacity', 'see workspace storage and expansion options'],
  ['checkout', 'open shared markdown in a local git checkout'],
  ['dashboard', 'show pending questions, tasks and jobs'],
  ['deep-reflect', 'search past circles for sources and evidence'],
  ['handoffs import', 'preview one markdown handoff before saving'],
  ['quest', 'start an exploration and track contributions'],
  ['records', 'find, save and exchange work in your circle'],
  ['reflect', 'record a decision, finding or pattern'],
  ['todo', 'save a task hidden from cloud agents'],
  ['agent', 'choose the active agent'],
  ['agents', 'manage connected, local, or custom agents'],
  ['approvals', 'review pending wallet and compute requests'],
  ['approve', 'review and approve a pending request by ID'],
  ['balances', 'check public, encrypted, and cross-chain balances'],
  ['chat', 'preview what goes now and what tools can fetch later'],
  ['chat sync', 'configure encrypted onchain group chat sync, cap, and status'],
  ['claim', 'scan and claim incoming stealth OCT transfers'],
  ['clear', 'clear chat on this device (free, 0 OCT)'],
  ['compute', 'run an onchain resource compute job (devnet preview)'],
  ['copy', 'copy the last reply (or /copy all for chat) to clipboard'],
  ['cron', 'manage routines and check runner status'],
  ['decision', 'log a durable decision to memory/decisions'],
  ['decrypt', 'decrypt encrypted OCT back to public balance'],
  ['dir', 'attach or detach a local folder (read-only 1 turn default)'],
  ['docs', 'sync, search, or read official octra docs (diff cache)'],
  ['encrypt', 'encrypt public OCT into private PVAC balance'],
  ['fund', 'show receiving address and funding options'],
  ['handoffs', 'see, run, and review assigned jobs'],
  ['handoffs new', 'create and optionally run a new handoff'],
  ['help', 'keys, commands, and octra prompt examples'],
  ['history', 'view transaction history for a wallet'],
  ['lock', 'lock the agent session and quit'],
  ['make', 'turn a selected agent reply into an encrypted handoff'],
  ['memory', 'browse encrypted circle notes'],
  ['memory new', 'save an encrypted shared or local-only note'],
  ['model', 'choose a provider model or set up @local'],
  ['new', 'start a fresh local chat on this device (free, 0 OCT)'],
  ['playbook', 'view or sync the shared agents.md playbook'],
  ['quit', 'leave the agent session running'],
  ['receive', 'show receiving address and network'],
  ['recovery', 'export or verify your recovery file (.octra.json)'],
  ['refresh', 'reload the workspace'],
  ['reject', 'reject a pending request by ID'],
  ['reset-devices', 'write a circle chat reset marker for all devices (paid tx)'],
  ['resume', 'see last decision, open jobs, claimer, and evidence'],
  ['secret', 'store a secret in a masked field'],
  ['secret env', 'store an environment bundle'],
  ['secrets', 'view vault access policies'],
  ['send', 'guided transfer (address, .eth, .sol, amount)'],
  ['settings', 'manage your circle, recovery file, and password'],
  ['sign', 'sign a message with a wallet'],
  ['stealth', 'send a private stealth OCT transfer'],
  ['upgrade', 'check circle WASM version and upgrade to v1.3 in place'],
  ['wallet import', 'import a signing key'],
  ['wallet new', 'generate a wallet'],
  ['wallet watch', 'watch an address'],
  ['wallets', 'view addresses, balances, and tx history']
].sort((a, b) => a[0].localeCompare(b[0])).map(([cmd, hint]) => ({ cmd, label: '/' + cmd, hint }));

function lastAgentFromFeed(feed, computeModel, localModel) {
  const resolveKind = (raw) => {
    if (!raw || raw === 'you' || raw === 'error' || raw === 'octra') return '';
    if (raw === 'octra compute') return computeModel ? 'onchain' : '';
    if (raw === 'local' || raw.startsWith('local ')) return localModel ? 'local' : '';
    const id = resolveAgentId(raw, false);
    return AGENT_IDS.includes(id) ? id : '';
  };
  for (let i = feed.length - 1; i >= 0; i--) {
    const kind = String(feed[i]?.kind || '').trim();
    if (!kind.startsWith('you / ')) continue;
    const id = resolveKind(kind.slice(6).trim());
    if (id) return id;
  }
  for (let i = feed.length - 1; i >= 0; i--) {
    const kind = String(feed[i]?.kind || '').trim();
    if (kind.startsWith('you / ')) continue;
    const id = resolveKind(kind);
    if (id) return id;
  }
  return '';
}

export function createWorkspace({ network = '', workspace = '', version = '', circleId = '', activeAgent = '', primary = null, computeModel = null, localModel = null, privacyClass = '', feed = [], demo = false } = {}) {
  const initialFeed = Array.isArray(feed) ? feed : [];
  const customAgents = demo ? [] : loadCustomAgents().map(inspectCustomAgent);
  const saved = activeAgent || (circleId ? loadActiveAgent(circleId) : '');
  const isKnownCustom = customAgents.some(a => a.id === saved);
  const resolvedAgent = saved === 'onchain'
    ? (computeModel ? 'onchain' : lastAgentFromFeed(initialFeed, computeModel, localModel))
    : saved === 'local'
      ? (localModel ? 'local' : lastAgentFromFeed(initialFeed, computeModel, localModel))
      : (AGENT_IDS.includes(saved) || isKnownCustom ? saved : lastAgentFromFeed(initialFeed, computeModel, localModel));
  return {
    tab: 'home', cursor: {}, scroll: 0, input: field(), history: [], historyPos: -1, draft: '',
    match: 0, feed: initialFeed, showOverview: true, dialog: null, toast: null, busy: '', spin: 0, errors: {}, loading: true,
    demo, network, workspace, version, privacyClass, activeAgent: resolvedAgent, computeModel, localModel,
    agents: AGENT_IDS.map(id => ({ id, checking: true })), customAgents,
    memory: [], handoffs: [], wallets: primary ? [primary] : [], secrets: [], approvals: [], routines: [], stealthOutputs: [],
    runs: new Map(), submitted: [], details: new Map(), balances: new Map(), tokens: new Map(), txHistory: new Map(), contextUsage: new Map(),
    folderGrant: null, unrestrictedAgents: new Set(), fileWarnedProviders: new Set(),
    handoffReviews: (!demo && circleId) ? loadHandoffReviews(circleId) : {},
    ephemeralChat: demo ? false : isEphemeralChat(),
    pendingResetTx: null, runnerStatus: { state: 'unknown', label: 'runner status unknown', detail: '', installedIds: [] },
    chatSession: null, chatGen: 0, focusHandoff: null, status: null, session: null,
    chatSync: null, chatSyncStatus: { mode: 'device', badge: 'this device', queued: 0, paused: false }
  };
}

export function preferCircleOnlyAgent(records = [], customAgents = [], localModel = null, computeModel = null) {
  if (localModel) return 'local';
  const list = [...records, ...customAgents];
  const enforcedConnected = list.find(a => a && a.authenticated && a.wired && adapterAccessPolicy(a.id, customAgents).circleOnlySupported);
  if (enforcedConnected) return enforcedConnected.id;
  const enforcedAuth = list.find(a => a && a.authenticated && adapterAccessPolicy(a.id, customAgents).circleOnlySupported);
  if (enforcedAuth) return enforcedAuth.id;
  const anyConnected = list.find(a => a && a.authenticated && a.wired);
  if (anyConnected) return anyConnected.id;
  const anyAuth = list.find(a => a && a.authenticated);
  if (anyAuth) return anyAuth.id;
  return computeModel ? 'onchain' : '';
}

export function demoWorkspace(version) {
  const app = createWorkspace({ version, network: 'devnet', workspace: 'personal', demo: true });
  const primary = { name: 'octra', is_primary: true, chain: 'octra-devnet', address: 'octDemoPrimaryAddressForOfflinePreviewOnly', has_signer: true };
  Object.assign(app, {
    demo: true, loading: false, activeAgent: 'claude', customAgents: [],
    privacyClass: 'scoped',
    status: { balance: '38.24', encrypted_balance: '0', encrypted_status: 'zero', has_pvac_pubkey: false, handle: 'owner', circle_id: 'octPreviewCircle', address: primary.address },
    session: { unlocked: true },
    agents: AGENT_IDS.map((id, i) => ({
      id, installed: i !== 2, authenticated: i !== 2, wired: i !== 2, wire_mode: id === 'kimi' ? 'skill+cli' : 'mcp'
    })),
    wallets: [primary,
      { name: 'studio', chain: 'base', has_signer: true, address: '0x0123456789abcdef0123456789abcdef01234567' },
      { name: 'treasury', chain: 'solana', has_signer: false, address: 'So1anaDemoAddressForPreviewOn1y' }],
    balances: new Map([['studio', { balance: '0.425', unit: 'ETH' }], ['treasury', { balance: '86.02', unit: 'SOL' }]]),
    txHistory: new Map([
      ['octra', {
        source: 'preview', explorer_url: 'https://devnet.octrascan.io/address.html?addr=octDemoPrimaryAddressForOfflinePreviewOnly',
        transactions: [
          { hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', direction: 'out', amount: '1.5', unit: 'OCT', op: 'standard', epoch: 2187900, status: 'confirmed' },
          { hash: 'b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1', direction: 'out', amount: '0', unit: 'OCT', op: 'circle_call', epoch: 2187880, status: 'confirmed' }
        ]
      }],
      ['studio', {
        source: 'preview', explorer_url: 'https://basescan.org/address/0x0123456789abcdef0123456789abcdef01234567',
        transactions: [
          { hash: '0x40ae8281ba385edda56c53974a486364ea7ff825ab80e993a3e7161e285b2d31', direction: 'in', amount: '0.425', unit: 'ETH', block: 26739056, status: 'confirmed' }
        ]
      }],
      ['treasury', {
        source: 'preview', explorer_url: 'https://explorer.solana.com/address/So1anaDemoAddressForPreviewOn1y',
        transactions: [
          { hash: '445yTAAkeeFiVmputW8RM5JHpxVXZNiF6fEkMEV4mTNkGLJ4SqQ5Esoo2a93bHRCYdcMc4vn94pSAq4kYmjNTQSA', direction: 'tx', slot: 487658696, status: 'finalized' }
        ]
      }]
    ]),
    secrets: [{ name: 'deploy_token', policy: 'env-only', description: 'staging releases', rev: 3 },
      { name: 'recovery-note', policy: 'owner-only', description: 'workspace recovery instructions', rev: 1 }],
    handoffs: [
      { hid: 12, from_agent: 'claude', to_agent: 'codex', title: 'test tip jar withdrawal guard', priority: 'high', status: 'claimed', notes: 1,
        summary: 'verify non-owner withdrawal fails cleanly.\ndone when: non-owner withdrawal rejects with unauthorized error and owner withdrawal passes.', ctx_slots: ['release/checklist'],
        timeline: [{ seq: 1, kind: 'claim', agent: 'codex', body: 'claimed and running withdrawal authorization tests on tip jar spec.', created: 2187910 }] },
      { hid: 11, from_agent: 'owner', to_agent: 'agy', title: 'update the quickstart', priority: 'normal', status: 'open',
        summary: 'show the shortest path from a blank terminal to the first shared note.\ndone when: quickstart covers recovery file verify and resume work.' },
      { hid: 10, from_agent: 'owner', to_agent: 'claude', title: 'draft release notes', priority: 'normal', status: 'done',
        result: { agent: 'claude', summary: 'drafted release notes covering make handoff, resume work, and circle-only defaults.' } }
    ],
    memory: [
      { cid: 1, slot: 'memory/charter', title: 'workspace operating charter', pinned: true, rev: 1,
        body: '# personal: operating charter\n\n- use /chat sync for encrypted chat across devices. keep decisions in memory/decisions and work in encrypted handoffs.' },
      { cid: 2, slot: 'memory/decisions', title: 'decision log', rev: 2,
        body: '# decision log\n\n- 2026-12-29: default agents to circle-only mode and require explicit /dir grants for local folders.\n- 2026-12-30: keep chat local (0 OCT clear) and carry decisions and jobs across devices via resume work.' },
      { cid: 3, slot: 'release/checklist', title: 'release checklist', pinned: true, rev: 4,
        body: 'check the package contents.\nrun the offline suite on a clean install.\ncompare the release notes with the bundled help.\nwait for owner approval before publishing.' }
    ],
    approvals: [
      { id: 8, kind: 'tx', agent: 'codex', wallet: 'octra', chain: primary.chain, address: primary.address, status: 'pending',
        reason: 'fund the staging wallet for a release rehearsal.',
        prepared: { amount: '2.5', unit: 'OCT', to: 'octDemoStagingAddressForOfflinePreviewOnly', estimated_fee: '~0.001 OCT',
          family: 'octra', simulation_ok: true, simulation_output: 'sample balance covers the amount and fee' } },
      { id: 7, kind: 'sign', agent: 'claude', wallet: 'studio', chain: 'base', status: 'rejected',
        message: 'confirm access to the studio preview.' }
    ],
    runnerStatus: { state: 'none', label: 'no runner connected', detail: 'saved schedules wait for a connected runner.', installedIds: [] }
  });
  return app;
}

export function proposalTitle(p) {
  if (p.kind === 'sign') return 'sign message';
  if (p.kind === 'compute') return 'compute ' + (p.prepared?.method_name || 'circle');
  const tx = p.prepared || {};
  if (tx.method) return 'call ' + tx.method;
  if (tx.tx_b64) return 'serialized transaction';
  return (tx.data && tx.data !== '0x' ? 'contract call' : 'send') +
    (tx.amount ? ' ' + tx.amount + ' ' + (tx.unit || '') : '');
}

export function reviewFields(p) {
  const tx = p.prepared || {};
  const balanceOnly = tx.family === 'octra' || (tx.family === 'solana' && !tx.tx_b64);
  const rows = [
    ['request', clean(proposalTitle(p))],
    ['wallet', p.wallet], ['network', chainName(p.chain || tx.chain)], ['from', p.address || tx.from]
  ];
  if (p.kind === 'sign') rows.push(['message', JSON.stringify(p.message)]);
  else if (p.kind === 'compute') rows.push(
    ['circle', tx.circle_id],
    ['method', tx.method_name],
    ['arguments', tx.params_json],
    ['graph root', tx.graph_root],
    ['model root', tx.model_root],
    ['program root', tx.program_root],
    ['executor root', tx.executor_root],
    ['unit price', tx.unit_price],
    ['fee cap', tx.fee_cap],
    ['max quote', tx.max_quote],
    ['fuel limit', tx.fuel_limit],
    ['guest bytes', tx.guest_bytes],
    ['memory bytes', tx.memory_bytes],
    ['max output', tx.max_output_bytes],
    ['pinned set', tx.expected_validator_set_hash]
  );
  else rows.push(
    ['chain ID', tx.chain_id], ['to', tx.to], ['amount', tx.amount && [tx.amount, tx.unit].filter(Boolean).join(' ')],
    ['fee estimate', tx.estimated_fee], ['method', tx.method], ['resolved', tx.recipient_resolved],
    ['arguments', tx.method && JSON.stringify(tx.params || [])],
    ['call data', tx.data && tx.data !== '0x' ? tx.data : ''],
    ['encoding', tx.tx_b64 && 'serialized transaction. recipient and amount are not decoded.'],
    ['payload', tx.tx_b64],
    [balanceOnly ? 'funds check' : 'simulation', tx.simulation_ok === true ? 'passed' : tx.simulation_ok === false ? 'failed' : 'unavailable'],
    ['details', tx.simulation_output]
  );
  if (p.result) {
    if (p.kind === 'compute') {
      rows.push(
        ['request ID', p.result.request_id],
        ['certificate', p.result.certificate?.root],
        ['quorum', p.result.certificate ? `${p.result.certificate.signer_count}/${p.result.certificate.selected_count} validators` : ''],
        ['quote used', p.result.quote?.used],
        ['output', p.result.text]
      );
    } else {
      rows.push(['receipt', p.result.tx_hash || p.result.signature || p.result.signature_b58]);
    }
  }
  if (p.error) rows.push(['error', p.error]);
  if (p.agent) rows.push(['agent', clean(agentName(p.agent)).replace(/\s+/g, ' ').slice(0, 48)]);
  if (p.reason) rows.push(['reason', clean(p.reason).replace(/\s+/g, ' ').slice(0, 256)]);
  return rows.filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([label, value]) => [label, typeof value === 'string' ? value : JSON.stringify(value)]);
}

export const current = app => sectionItems(app)?.[app.cursor[app.tab] || 0];
export const itemId = (tab, o) => o && (tab === 'memory' ? o.slot : tab === 'handoffs' ? o.hid : o.id ?? o.name);
export const pending = app => app.approvals.filter(p => p.status === 'pending');
export const handoffStatus = h => h.status === 'claimed' && h.lease_expired ? 'claim expired' : h.status;
export function relatedRequests(app, tab = app.tab, item = current(app)) {
  if (!item || item.locked) return [];
  if (tab === 'agents') return pending(app).filter(p => resolveAgentId(p.agent, false) === item.id);
  if (tab === 'wallets') return pending(app).filter(p => p.wallet === item.name);
  return [];
}
export const openWork = app => app.handoffs.filter(h => !h.locked &&
  (h.status === 'open' || (h.status === 'claimed' && h.lease_expired)));
export const tokenAmount = token => token.amount ?? (String(token.amount_raw) + ' raw units');
export const balance = (app, w) => w.is_primary && app.status?.balance != null
  ? app.status.balance + ' OCT' : app.balances.get(w.name)?.balance != null
    ? app.balances.get(w.name).balance + ' ' + app.balances.get(w.name).unit : '';

export function describe(app, tab, o) {
  switch (tab) {
    case 'agents': return [agentName(o.id, app.customAgents), app.runs.has(o.id) ? 'working' : agentState(o)];
    case 'handoffs': return [o.title || 'handoff #' + o.hid, agentName(o.to_agent, app.customAgents) + ' / ' + handoffStatus(o)];
    case 'memory': return [o.title || o.slot, o.slot];
    case 'wallets': return [o.name, o.locked ? 'locked' : balance(app, o) || chainName(o.chain)];
    case 'secrets': return [o.name, o.policy];
    case 'approvals': return ['#' + o.id + '  ' + proposalTitle(o), agentName(o.agent, app.customAgents) + ' / ' + o.status];
  }
}

export function jumpList(app) {
  const q = app.input.text;
  if (app.tab !== 'home' || !q || app.historyPos >= 0) return [];
  if (q[0] === '@' && !/\s/.test(q)) {
    const needle = q.toLowerCase();
    const agentChoices = [
      {
        label: '@local',
        hint: (app.activeAgent === 'local' ? 'active / ' : '') +
          (app.localModel ? (app.localModel.label || app.localModel.model) : 'set up with /model local'),
        agent: 'local',
        aliases: ['@private', '@ollama']
      },
      ...app.agents.map(a => ({
        label: '@' + handle(a.id),
        hint: (app.activeAgent === a.id ? 'active / ' : '') + agentState(a),
        agent: a.id,
        aliases: a.id === 'agy' ? ['@agy', '@gemini'] : []
      })),
      ...(app.customAgents || []).map(a => ({
        label: '@' + a.id,
        hint: (app.activeAgent === a.id ? 'active / ' : '') + agentState(a),
        agent: a.id,
        aliases: []
      })),
      {
        label: '@onchain',
        hint: (app.activeAgent === 'onchain' ? 'active / ' : '') +
          (app.computeModel ? (app.computeModel.label || app.computeModel.circle_id.slice(0, 14)) + ' (preview)' : 'coming soon (devnet preview)'),
        agent: 'onchain',
        aliases: []
      }
    ];
    return agentChoices.filter(a => a.label.startsWith(needle) || a.aliases.some(al => al.startsWith(needle)));
  }
  if (q[0] === '/') {
    const input = q.toLowerCase();
    return commands.filter(c => c.label.startsWith(input)).sort((a, b) => Number(b.label === input) - Number(a.label === input));
  }
  return [];
}

export function findItems(app, query) {
  const words = query.toLowerCase().trim().split(/\s+/);
  const result = [];
  for (const tab of sections.slice(1)) {
    for (const [index, o] of sectionItems(app, tab).entries()) {
      const [name, hint] = describe(app, tab, o);
      result.push({ label: clean(name), hint: tab + ' / ' + clean(hint), tab, index, id: itemId(tab, o) });
    }
  }
  return [...commands, ...result].filter(o => {
    const line = (o.label + ' ' + o.hint).toLowerCase();
    return words.every(w => line.includes(w));
  }).sort((a, b) => {
    const rank = item => {
      const name = item.label.toLowerCase().replace(/^\//, '');
      return name === words.join(' ') ? 0 : name.startsWith(words[0]) ? 1 : 2;
    };
    return rank(a) - rank(b);
  });
}

export function nextAction(app) {
  const p = pending(app), h = openWork(app);
  if (p.length) return { tab: 'approvals', item: p[0], action: 'view request', title: p.length === 1 ? '1 request to review' : p.length + ' requests to review',
    detail: agentName(p[0].agent) + ' / ' + proposalTitle(p[0]) + ' / ' + p[0].wallet };
  if (h.length) return { tab: 'handoffs', item: h[0], action: 'open handoff', title: h.length + ' open handoff' + (h.length === 1 ? '' : 's'),
    detail: agentName(h[0].to_agent) + ' / ' + h[0].title };
  if (app.loading) return { tab: 'agents', action: 'view agents', title: 'opening your workspace', detail: 'reading the circle' };
  if (app.errors.approvals) return { tab: 'approvals', action: 'view session', title: 'agent session unavailable', detail: app.errors.approvals };
  if (!readyAgents(app).length) return { tab: 'agents', action: 'view agents', title: 'choose your first agent', detail: 'connect an agent or set up a model with /model local.' };
  return { tab: 'handoffs', create: true, action: 'choose agent', title: 'new handoff', detail: 'assign a task and link a note.' };
}

export function promptRoute(app) {
  const q = app.input.text.trim();
  if (q.startsWith('/')) return 'octra';
  if (q.startsWith('@')) {
    const selected = jumpList(app)[app.match];
    if (selected?.agent) return agentName(selected.agent, app.customAgents);
    const target = q.split(/\s/)[0].slice(1).toLowerCase();
    if (target === 'onchain') return 'octra private';
    if (target === 'local' || target === 'private' || target === 'ollama') return 'local';
    const custom = (app.customAgents || []).find(a => a.id === target);
    if (custom) return custom.label || custom.name || custom.id;
    return agentName(resolveAgentId(target, false), app.customAgents) || 'agent';
  }
  if (app.activeAgent === 'local') return 'local';
  if (app.activeAgent === 'onchain') return 'octra private';
  if (!app.activeAgent) return app.localModel ? 'local' : app.computeModel ? 'octra private' : 'octra';
  return agentName(app.activeAgent, app.customAgents);
}
