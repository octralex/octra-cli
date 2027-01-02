import { checkDispatchAccess, describeAccessScope } from './access.js';
import { isLocalOnlyContext, resolveAgentId } from './agent-names.js';
import { isLoopbackUrl } from './rpc.js';
import { clean } from './terminal.js';
const kindOf = m => `${m?.kind || ''}`.trim().toLowerCase();
export const isLocalChatEntry = m =>
  !!m?.localOnly || m?.visibility === 'local-only' || /^(?:(?:you|peer:[^/]+) \/ )?local(?: |$)/.test(kindOf(m));
export function chatExcerpt(feed = [], { includeLocal = false } = {}) {
  const noErrors = Array.isArray(feed) ? feed.slice(-20).filter(m => kindOf(m) !== 'error') : [];
  const visible = includeLocal ? noErrors : noErrors.filter(m => !isLocalChatEntry(m));
  const items = [];
  let budget = 12000;
  for (let i = visible.length - 1; i >= 0 && budget > 0; i--) {
    const m = visible[i];
    if (!m?.text) continue;
    const [kind, raw] = [m.kind || 'chat', String(m.text).trim()];
    const limit = visible.length - i <= 4 ? 3000 : 800;
    const text =
      raw.length <= limit ? raw : raw.slice(0, Math.floor(limit * 0.55)) + '\n[...]\n' + raw.slice(-Math.floor(limit * 0.4));
    budget -= kind.length + 3 + text.length;
    items.push({ kind, text, ...(m.fileDerived ? { fileDerived: true, folder: m.folder || '' } : {}) });
  }
  return { items: items.reverse(), skippedLocal: noErrors.length - visible.length };
}
export const formatRecentChatBlock = (feed, options) =>
  chatExcerpt(feed, options)
    .items.map(m => '[' + m.kind + ']\n' + m.text)
    .join('\n\n');
export const chatHandle = id => '@' + (id === 'agy' ? 'antigravity' : id);
export function chatAuthor(kind, customAgents = []) {
  const raw = String(kind || 'chat');
  const self = raw.startsWith('you / ');
  let [peer, label] = ['', self ? raw.slice(6) : raw];
  if (!self && raw.startsWith('peer:')) {
    const sep = raw.indexOf(' / ');
    if (sep > 5) [peer, label] = [clean(raw.slice(5, sep)).trim(), raw.slice(sep + 3)];
  }
  const [low, list] = [label.toLowerCase(), Array.isArray(customAgents) ? customAgents : []];
  const custom = list.find(a => a.id === low || String(a.label || '').toLowerCase() === low);
  if (custom) return { self, ...(peer && { peer }), label: chatHandle(custom.id), agent: custom.id };
  const id = resolveAgentId(label, false);
  const agent = ['octra', 'octra compute', 'octra private', 'you', 'error', 'chat'].includes(low) ? '' : id;
  return { self, ...(peer && { peer }), label: agent ? chatHandle(agent) : label, agent };
}
export const agentReplies = (feed = [], customAgents = []) =>
  feed
    .map((entry, idx) => ({ entry, idx, author: chatAuthor(entry?.kind, customAgents) }))
    .filter(
      ({ entry, author }) =>
        !author.self && !author.peer && !['error', 'octra'].includes(entry?.kind) && String(entry?.text || '').trim()
    );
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
const messages = n => (n === 1 ? '1 message' : n + ' messages');
function deviceAccess(id, { ok, mode, grant, reason, policy }) {
  if (!id) return 'no recipient selected.';
  if (!ok) return 'blocked: ' + reason;
  if (mode === 'circle-only') return 'no project folder or shell access (' + (policy.detail || 'circle only') + ').';
  if (mode === 'local-workspace') return 'local workspace on this device (octra workspace tools + runner tools).';
  if (mode === 'unrestricted') return 'local tools explicitly allowed for this runner on this device.';
  const scope = mode === 'folder-write' ? 'read/write' : mode.slice(7);
  return `${scope} in ${grant.path} (${grant.remainingTurns} turns left). files read may reach the provider.`;
}
export function chatPreview(app, choice) {
  const id = chatTarget(app, choice),
    local = id === 'local';
  const status = ['send status', 'preview only. no message sent.'];
  if (id === 'onchain') {
    const title = 'octra private onchain (coming soon)';
    const description = 'devnet compute jobs receive only this prompt. shared chat stays out.';
    const fields = [status, ['goes now', 'prompt for this request only'], ['can fetch later', 'none (no circle or local tools)']];
    return { title, description, fields, messages: [] };
  }
  const [receiver, customAgents] = [id ? chatHandle(id) : '', app.customAgents || []];
  const options = {
    agentId: id,
    customAgents,
    folderGrant: app.folderGrant,
    allowUnrestricted: app.unrestrictedAgents?.has(id),
    workspaceMode: app.workspaceMode
  };
  const [access, custom] = [checkDispatchAccess(options), customAgents.find(a => a.id === id)];
  const ready = local ? app.localModel : custom?.authenticated || app.agents.some(a => a.id === id && a.authenticated);
  const { items, skippedLocal } = chatExcerpt(app.feed, { includeLocal: local });
  const pinned = (app.memory || []).filter(n => n.pinned && !n.locked && (local || !isLocalOnlyContext(n)));
  const secrets = (app.secrets || []).filter(s => !s.locked && s.policy === 'agent-readable');
  let provider = access.policy.providerType;
  if (local && app.localModel) {
    const { url } = app.localModel;
    provider = (isLoopbackUrl(url) ? 'local on this machine' : 'remote endpoint') + ' (' + url + ')';
  } else if (custom?.manifest?.url) provider = 'compatible endpoint (' + custom.manifest.url + ')';
  const scope = id ? describeAccessScope(options) : 'none';
  const recipient = receiver ? receiver + ' / ' + provider : '(none)';
  const fields = [['recipient', recipient], ['scope', scope], status];
  const notes = pinned.length ? ' / pinned: ' + pinned.map(n => n.slot || n.title).join(', ') : '';
  fields.push(['goes now', messages(items.length) + ' from chat' + notes + ' / octra docs']);
  const files = items.filter(m => m.fileDerived);
  if (files.length) {
    const folders = [...new Set(files.map(x => x.folder).filter(Boolean))].join(', ') || 'attached folder';
    const warning = messages(files.length) + ' came from local folder reads (' + folders + ').';
    fields.push(['file warning', warning + ' forwarding sends that text to ' + (receiver || 'the next provider') + '.']);
  }
  const later = local ? 'shared and local-only notes and handoffs' : 'shared notes, handoffs, docs, wallet balances and history';
  const list = secrets.slice(0, 4);
  const names = list.map(s => s.name).join(', ') || 'owner-only and wallet keys stay hidden';
  const available = later + '. ' + secrets.length + ' agent-readable secrets: ' + names;
  fields.push(['can fetch later', available + '. permitted circle writes. transfers and signatures require owner approval.']);
  fields.push(['on this device', deviceAccess(id, access)]);
  let description = 'pick an agent with @ to continue this conversation.';
  if (app.demo) description = 'offline example. nothing is sent.';
  else if (id && !ready) description = 'set up ' + receiver + ' in the agents tab before sending a message.';
  else if (id && !access.ok) description = 'access blocked for ' + receiver + '. switch to @claude or @local.';
  else if (local) description = 'the configured endpoint receives shared and local messages.';
  else if (receiver) description = 'only ' + receiver + ' will reply. switch with @ to pass the conversation on.';
  if (skippedLocal) description += ' skipping ' + skippedLocal + ' local message' + (skippedLocal === 1 ? '.' : 's.');
  const title = (receiver ? receiver + ' / ' : '') + 'chat context';
  return { title, description, fields, messages: items };
}
export const exampleChat = () => [
  { kind: 'you / claude code', text: 'design a tip jar circle. who can withdraw?' },
  { kind: 'claude code', text: 'anyone can tip. only the creator can withdraw.' },
  { kind: 'you / codex', text: 'build that and test both roles.' },
  { kind: 'codex', text: 'both tests passed. only the creator could withdraw.' }
];
