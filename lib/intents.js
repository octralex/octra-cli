import { CHAT_SESSION_SLOT, isChatSyncSlot, isReservedSystemSlot } from './agent-names.js';
import { AuthError, errorMessage, ValidationError } from './errors.js';
import { parseIntent } from './intents-parse.js';
import { isPrimaryWalletAlias, normalizeChain } from './wallets.js';
export { guidedSend, parseIntent, tryParseIntent } from './intents-parse.js';
const DEFAULT_NETWORK_ASSETS = ['OCT', 'OCTRA', 'ETH', 'ETHEREUM', 'SOL', 'SOLANA'];
function fail(message) {
  throw new ValidationError(message);
}
export function findWallet(wallets, name) {
  const key = String(name).trim().toLowerCase();
  const exact = wallets.filter(w => w.name?.toLowerCase() === key);
  if (exact.length > 1) fail(`duplicate wallet name "${name}"`);
  const named = exact.filter(w => !w.is_primary);
  if (named.length === 1) return named[0];
  if (!isPrimaryWalletAlias(key)) return undefined;
  const primary = wallets.filter(w => w.is_primary);
  if (primary.length > 1) fail(`duplicate wallet name "${name}"`);
  return primary[0];
}
export async function signatureReview(client, name, message) {
  let meta = await client.getSecret(name, { callerRole: 'owner' });
  if (meta?.kind === 'wallet' && !meta.archived) {
    if (!String(meta.value || '').trim()) fail(`wallet "${meta.name}" is watch-only (no signing key stored)`);
  } else {
    if (!isPrimaryWalletAlias(name)) fail(`wallet "${name}" not found`);
    meta = client.primaryOctraWalletMeta();
  }
  const text = String(message ?? '');
  if (!text) fail('message required for signature proposal');
  if (Buffer.byteLength(text, 'utf8') > 16384) fail('signature message exceeds 16 KiB limit');
  return { kind: 'sign', wallet: meta.name, chain: meta.chain, address: meta.address, message: text };
}
function transferRoute(parsed) {
  const chain = normalizeChain(parsed.chain);
  const usePrimary = !parsed.wallet && chain.family === 'octra' && !parsed.explicit_chain;
  const reason = parsed.wallet ? '' : String(parsed.reason || '');
  return { chain, usePrimary, hints: [...reason.matchAll(/(?:^|\s)(from\s+([a-zA-Z0-9_./-]+))/gi)] };
}
function namedTransferWallet(parsed, all, chain) {
  const w = findWallet(all, parsed.wallet);
  if (!w) fail(`wallet "${parsed.wallet}" not found`);
  if (w.locked || w.has_signer === false) fail('no signing wallet named ' + parsed.wallet);
  const actual = normalizeChain(w.chain);
  const explicit = parsed.explicit_chain || !DEFAULT_NETWORK_ASSETS.includes(parsed.asset);
  if (actual.unit !== chain.unit || (explicit && actual.id !== chain.id))
    fail(`${w.name} is on ${actual.id}. choose a ${chain.id} wallet.`);
  return w;
}
export function transferWallets(parsed, all) {
  const { chain, usePrimary, hints } = transferRoute(parsed);
  const misplaced = hints.find(([, , name]) => findWallet(all, name));
  if (misplaced) fail(`place wallet routing ("${misplaced[1]}") directly after the amount or recipient, before the reason`);
  const usable = all.filter(w => !w.locked && w.has_signer !== false);
  if (usePrimary) {
    const primary = usable.find(w => w.is_primary);
    if (!primary) fail('primary octra wallet unavailable');
    return [primary];
  }
  if (parsed.wallet) return [namedTransferWallet(parsed, all, chain)];
  const exact = usable.filter(w => w.chain === chain.id);
  if (!exact.length) fail(`no signing wallet on ${chain.id}. add a wallet on this network first.`);
  return exact;
}
async function pickWalletForChain(client, parsed) {
  const { usePrimary, hints } = transferRoute(parsed);
  if (usePrimary && !hints.length) return 'octra';
  const { primary_wallet: stored, wallets } = await client.listWallets();
  const primary = stored || client.primaryOctraWalletMeta?.();
  const all = [primary && { ...primary, is_primary: true }, ...wallets].filter(Boolean);
  const matches = transferWallets(parsed, all);
  if (matches.length > 1)
    fail(`multiple ${parsed.chain} signing wallets available (${matches.map(w => w.name).join(', ')}). specify "from <wallet>"`);
  return matches[0].name;
}
async function allBalances(client) {
  const { wallets } = await client.listWallets();
  const read = async name => {
    try {
      return await client.getWalletBalance(name);
    } catch (err) {
      return { name, error: errorMessage(err) };
    }
  };
  return { balances: await Promise.all(['octra', ...wallets.map(w => w.name)].map(read)) };
}
async function readAddresses(client) {
  const { primary_wallet: primary, wallets } = await client.listWallets();
  return { circle_id: client.circleId, primary_wallet: primary || client.primaryOctraWalletMeta(), wallets: wallets || [] };
}
function writeContext(client, { slot, body }, agent) {
  const key = String(slot || '')
    .trim()
    .toLowerCase();
  if (isReservedSystemSlot(key) || isChatSyncSlot(key) || key === CHAT_SESSION_SLOT) fail(`slot "${slot}" is reserved`);
  return client.putContext({ slot, title: slot, body, agent });
}
const decision = (decide, verb) => {
  if (decide) return decide;
  throw new AuthError(`approvals require an unlocked session daemon (use "octra wallet ${verb} <id>")`);
};
const actor = (client, agent) => agent || client.handle || 'owner';
function backupGuidance(client) {
  const isLocal = client?.workspaceMode === 'local';
  const addr = client?.primaryOctraWalletMeta?.()?.address || client?.signer?.address || '';
  if (!isLocal) {
    return {
      workspace_mode: 'circle',
      already_backed_up: true,
      circle_id: client?.circleId || '',
      message: 'this workspace is already backed up to an encrypted octra circle.',
      owner_commands: { tui: '/recovery', cli: 'octra recovery export' }
    };
  }
  return {
    workspace_mode: 'local',
    already_backed_up: false,
    requires_owner_action: true,
    owner_only: true,
    address: addr,
    network: client?.network || 'mainnet',
    recommended_fund_oct: '10',
    summary:
      'encrypts all local notes, handoffs, secrets, and wallets on this device (AES-256-GCM + 128 MiB scrypt) and saves them to an encrypted octra circle reusing the same octra wallet address. resumable via graduation.json.',
    message:
      'agents cannot deploy a circle or spend OCT. ask the owner to run /backup in the octra TUI (or "octra backup" in the CLI).',
    owner_commands: { tui: '/backup', cli: 'octra backup', alias_tui: '/upgrade-to-circle', alias_cli: 'octra upgrade-to-circle' }
  };
}
const READ_ACTIONS = {
  status: client => client.getStatus(),
  backup_circle: client => backupGuidance(client),
  address: client => readAddresses(client),
  approve_proposal: (client, p, { approveProposal }) => decision(approveProposal, 'approve')(p.id),
  reject_proposal: (client, p, { rejectProposal }) => decision(rejectProposal, 'reject')(p.id, p.reason),
  list_wallets: client => client.listWallets(),
  list_handoffs: client => client.listHandoffs({ status: 'all', limit: 20 }),
  list_contexts: client => client.listContexts({ limit: 20 }),
  list_proposals: (client, p, { listProposals }) => (listProposals ? listProposals() : { total: 0, proposals: [] }),
  balance: (client, p) => client.getWalletBalance(p.wallet),
  balances_all: client => allBalances(client),
  circle_view: (client, p) =>
    typeof client.circleView === 'function'
      ? client.circleView(p.circle_id, p.method, p.params)
      : client.rpc.viewJson(p.circle_id, p.method, p.params, client.signer),
  handoff_create: (client, p, { agent }) =>
    client.createHandoff({ fromAgent: actor(client, agent), toAgent: p.to_agent, title: p.title, summary: p.summary }),
  ctx_put: (client, p, { agent }) => writeContext(client, p, actor(client, agent))
};
async function transferParams(client, parsed, agent) {
  const { action, reason } = parsed;
  if (action === 'circle_call') {
    const { wallet, circle_id: to, method, params } = parsed;
    return { name: wallet || 'octra', to, method, params, agent, reason };
  }
  const name = await pickWalletForChain(client, parsed);
  return { name, to: parsed.to, amount: parsed.amount, data: parsed.data || '0x', agent, reason };
}
export async function executeIntent(client, rawText, options = {}) {
  const { agent = 'owner', proposeTx = null, proposeSign = null, proposePrivacy = null } = options;
  const parsed = parseIntent(rawText);
  const { action } = parsed;
  if (Object.hasOwn(READ_ACTIONS, action)) {
    const result = await READ_ACTIONS[action](client, parsed, { ...options, agent });
    return { ok: true, intent: parsed, result };
  }
  const review = { ok: true, intent: parsed, requires_approval: true };
  if (action === 'send' || action === 'circle_call') {
    const params = await transferParams(client, parsed, agent);
    if (proposeTx) return { ...review, result: await proposeTx(params) };
    return { ...review, prepared: await client.prepareWalletTx(params) };
  }
  if (action === 'privacy') {
    const { op, amount = '', to = '', output_id = 0, refresh = false, reason } = parsed;
    const params = {
      op,
      ...(amount && { amount }),
      ...(to && { to }),
      ...(output_id && { output_id }),
      ...(refresh && { refresh }),
      agent,
      reason
    };
    if (proposePrivacy) return { ...review, result: await proposePrivacy(params) };
    return { ...review, prepared_privacy: await client.preparePrivacyAction({ ...params, outputId: output_id }) };
  }
  if (action !== 'sign') fail(`unsupported intent action: ${action}`);
  const params = { name: parsed.wallet || 'octra', message: parsed.message, agent, reason: parsed.reason };
  if (proposeSign) return { ...review, result: await proposeSign(params) };
  return { ...review, prepared_sign: params };
}
