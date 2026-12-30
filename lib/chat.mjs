import { adapterAccessPolicy, checkDispatchAccess, describeAccessScope } from './access.mjs';
import { resolveAgentId } from './agent-names.mjs';
import { isLocalOnlyContext } from './client.mjs';
import { isLoopbackUrl } from './local-model.mjs';

export function isLocalChatEntry(entry) {
  const label = String(entry?.kind || '').trim().toLowerCase();
  return /^(?:you \/ )?local(?: |$)/.test(label);
}

export function chatExcerpt(feed = [], { includeLocal = false } = {}) {
  const recent = Array.isArray(feed) ? feed.slice(-20) : [];
  const visible = includeLocal ? recent : recent.filter(m => !isLocalChatEntry(m));
  const items = [];
  let budget = 12000;
  for (let i = visible.length - 1; i >= 0 && budget > 0; i--) {
    const m = visible[i];
    if (!m?.text) continue;
    const kind = m.kind || 'chat';
    const raw = String(m.text).trim();
    const limit = visible.length - i <= 4 ? 3000 : 800;
    const text = raw.length <= limit
      ? raw
      : raw.slice(0, Math.floor(limit * 0.55)) + '\n[...]\n' + raw.slice(-Math.floor(limit * 0.4));
    budget -= kind.length + 3 + text.length;
    items.push({ kind, text, ...(m.fileDerived ? { fileDerived: true, folder: m.folder || '' } : {}) });
  }
  return { items: items.reverse(), skippedLocal: recent.length - visible.length };
}

export function formatRecentChatBlock(feed, options) {
  return chatExcerpt(feed, options).items.map(m => '[' + m.kind + ']\n' + m.text).join('\n\n');
}

export function chatHandle(id) {
  return '@' + (id === 'agy' ? 'antigravity' : id);
}

export function chatAuthor(kind, customAgents = []) {
  const raw = String(kind || 'chat');
  const self = raw.startsWith('you / ');
  const label = self ? raw.slice(6) : raw;
  const low = label.toLowerCase();
  const custom = Array.isArray(customAgents)
    ? customAgents.find(a => a.id === low || String(a.label || '').toLowerCase() === low)
    : null;
  if (custom) return { self, label: chatHandle(custom.id), agent: custom.id };
  const id = resolveAgentId(label, false);
  const agent = ['octra', 'octra compute', 'octra private', 'you', 'error', 'chat'].includes(low) ? '' : id;
  return { self, label: agent ? chatHandle(agent) : label, agent };
}

export function chatTarget(app, choice) {
  const raw = app.input.text.trim();
  if (choice?.agent) return choice.agent;
  if (raw.startsWith('@')) {
    const token = raw.slice(1).split(/\s/)[0].toLowerCase();
    if ((app.customAgents || []).some(a => a.id === token)) return token;
    if (token === 'onchain') return 'onchain';
    if (['local', 'private', 'ollama'].includes(token)) return 'local';
    return resolveAgentId(token, false);
  }
  return app.activeAgent || (app.localModel ? 'local' : app.computeModel ? 'onchain' : '');
}

export function chatPreview(app, choice) {
  const id = chatTarget(app, choice);
  const receiver = id ? chatHandle(id) : '';
  if (id === 'onchain') {
    return {
      title: 'octra private onchain (coming soon)',
      description: 'Private onchain models are coming soon. Devnet compute jobs receive only the prompt for this request; shared chat stays out.',
      fields: [
        ['send status', 'Preview only. No message sent.'],
        ['goes now', 'Prompt for this request only'],
        ['can fetch later', 'None (no Circle or local tools)']
      ],
      messages: []
    };
  }
  const customAgents = app.customAgents || [];
  const policy = adapterAccessPolicy(id || '', customAgents);
  const allowUnrestricted = Boolean(app.unrestrictedAgents?.has?.(id));
  const access = id ? checkDispatchAccess({
    agentId: id,
    customAgents,
    folderGrant: app.folderGrant || null,
    allowUnrestricted
  }) : { ok: false, blocked: false, mode: 'none' };
  const scopeLabel = id ? describeAccessScope({
    agentId: id,
    customAgents,
    folderGrant: app.folderGrant || null,
    allowUnrestricted
  }) : 'none';
  const { items, skippedLocal } = chatExcerpt(app.feed, { includeLocal: id === 'local' });
  const count = items.length === 1 ? '1 message' : items.length + ' messages';
  const ready = id === 'local'
    ? Boolean(app.localModel)
    : app.agents.some(a => a.id === id && a.authenticated) || customAgents.some(a => a.id === id && a.authenticated);

  const pinnedNotes = (app.memory || [])
    .filter(n => n.pinned && !n.locked && (id === 'local' || !isLocalOnlyContext(n)))
    .map(n => n.slot || n.title);
  const readableSecrets = (app.secrets || []).filter(s => !s.locked && s.policy === 'agent-readable').map(s => s.name);
  const fileDerivedItems = items.filter(m => m.fileDerived);

  let providerInfo = policy.providerType;
  if (id === 'local' && app.localModel) {
    providerInfo = (isLoopbackUrl(app.localModel.url) ? 'local on this machine' : 'remote endpoint') + ' (' + app.localModel.url + ')';
  } else if (customAgents.some(a => a.id === id && a.manifest?.url)) {
    const c = customAgents.find(a => a.id === id);
    providerInfo = 'compatible endpoint (' + c.manifest.url + ')';
  }

  const onMacText = !id
    ? 'No recipient selected.'
    : !access.ok
      ? 'Blocked in Circle-only mode: ' + access.reason
      : access.mode === 'circle-only'
        ? 'No project folder or shell access (' + (policy.detail || 'Circle only') + ').'
        : access.mode === 'unrestricted'
          ? 'Local tools explicitly allowed for this runner on this Mac.'
          : `${access.grant.mode === 'read' ? 'Read' : access.grant.mode === 'write' ? 'Read/write' : 'Shell'} in ${access.grant.path} (${access.grant.remainingTurns} turn left). Files read may reach the provider.`;

  const fetchLater = [
    id === 'local' ? 'Shared + local-only notes and handoffs' : 'Shared notes, open handoffs, wallet balances and tx history',
    readableSecrets.length ? `${readableSecrets.length} agent-readable secret(s): ${readableSecrets.slice(0, 4).join(', ')}` : '0 agent-readable secrets (owner-only/wallet keys stay hidden)',
    'Permitted Circle writes (notes, handoffs); transfers/signatures require owner approval'
  ].join('. ');

  const active = app.demo ? 'Offline example. Nothing is sent.' :
    id && !ready ? 'Set up ' + receiver + ' in 3 agents before sending a message.' :
    id && !access.ok ? 'Circle-only mode unavailable for ' + receiver + '. Switch to @claude or @local, or explicitly allow local tools.' :
    id === 'local' ? 'The configured endpoint receives shared and local messages.' :
      receiver ? 'Only ' + receiver + ' will reply. Switch with @ to pass the conversation on.' :
        'Pick an agent with @ to continue this conversation.';
  const visibility = skippedLocal ? ' Skipping ' + skippedLocal + ' local ' + (skippedLocal === 1 ? 'message.' : 'messages.') : '';

  const fields = [
    ['recipient', receiver ? `${receiver} / ${providerInfo}` : '(none)'],
    ['scope', scopeLabel],
    ['send status', 'Preview only. No message sent.'],
    ['goes now', `${count} from chat` + (pinnedNotes.length ? ` / pinned: ${pinnedNotes.join(', ')}` : '')],
    ...(fileDerivedItems.length ? [['file warning', `${fileDerivedItems.length} message(s) came from local folder reads (${[...new Set(fileDerivedItems.map(x => x.folder).filter(Boolean))].join(', ') || 'attached folder'}). Forwarding sends that text to ${receiver || 'the next provider'}.`]] : []),
    ['can fetch later', fetchLater],
    ['on this Mac', onMacText]
  ];

  return {
    title: (receiver ? receiver + ' / ' : '') + 'chat context',
    description: active + visibility,
    fields,
    messages: items
  };
}

export function exampleChat() {
  return [
    { kind: 'you / claude code', text: 'Design a tip jar Circle. Who can withdraw?' },
    { kind: 'claude code', text: 'Anyone can tip. Only the creator can withdraw.' },
    { kind: 'you / codex', text: 'Build that and test both roles.' },
    { kind: 'codex', text: 'Both tests passed. Only the creator could withdraw.' }
  ];
}
