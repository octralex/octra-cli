import { resolveAgentId } from './agent-names.mjs';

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
    items.push({ kind, text });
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
      messages: []
    };
  }
  const { items, skippedLocal } = chatExcerpt(app.feed, { includeLocal: id === 'local' });
  const count = items.length === 1 ? '1 message' : items.length + ' messages';
  const ready = id === 'local'
    ? Boolean(app.localModel)
    : app.agents.some(a => a.id === id && a.authenticated) || (app.customAgents || []).some(a => a.id === id && a.authenticated);
  const active = app.demo ? 'Offline example. Nothing is sent.' :
    id && !ready ? 'Set up ' + receiver + ' in 3 agents before sending a message.' :
    id === 'local' ? 'The configured endpoint receives shared and local messages.' :
      receiver ? 'Only ' + receiver + ' will reply. Switch with @ to pass the conversation on.' :
        'Pick an agent with @ to continue this conversation.';
  const visibility = skippedLocal ? ' Skipping ' + skippedLocal + ' local ' + (skippedLocal === 1 ? 'message.' : 'messages.') : '';
  return {
    title: (receiver ? receiver + ' / ' : '') + 'chat context',
    description: active + visibility + '\n' + count + ' from chat. Circle notes and handoffs load separately.',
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
