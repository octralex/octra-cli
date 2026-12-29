import { normalizeChain } from './wallets.mjs';

const ASSET_TO_CHAIN = {
  oct: 'octra',
  octra: 'octra',
  eth: 'evm',
  ethereum: 'evm',
  base: 'base',
  arb: 'arbitrum',
  arbitrum: 'arbitrum',
  sepolia: 'sepolia',
  sol: 'solana',
  solana: 'solana'
};

const AGENT_ALIASES = {
  claude: 'claude',
  'claude-code': 'claude',
  'claude code': 'claude',
  codex: 'codex',
  kimi: 'kimi',
  agy: 'agy',
  antigravity: 'agy',
  any: 'any'
};

export function parseIntent(rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('intent text required');

  const sendMatch = text.match(
    /^(?:please\s+)?(?:send|transfer|pay)\s+(\d+(?:\.\d+)?)\s+([a-zA-Z0-9_-]+)(?:\s+(?:on|via)\s+([a-zA-Z0-9_-]+))?(?:\s+from\s+([a-zA-Z0-9_./-]+))?\s+to\s+([^\s]+)(?:\s+(?:with\s+)?data\s+(0x[0-9a-fA-F]+))?(?:\s+(.+))?$/i
  );
  if (sendMatch) {
    const [, amount, assetRaw, chainHint, walletHint, to, dataHex, note] = sendMatch;
    const assetKey = assetRaw.toLowerCase();
    const mappedChain = chainHint ? normalizeChain(chainHint).id : (ASSET_TO_CHAIN[assetKey] || null);
    if (!mappedChain) {
      throw new Error(`unsupported asset "${assetRaw}" in send intent (try OCT, ETH, SOL, or specify "on base|evm|arbitrum|sepolia|solana|octra")`);
    }
    return {
      action: 'send',
      amount,
      asset: assetRaw.toUpperCase(),
      chain: mappedChain,
      wallet: walletHint || '',
      to,
      data: dataHex || '0x',
      reason: note ? note.trim() : text
    };
  }

  const circleViewMatch = text.match(/^(?:view|read|query)\s+circle\s+(oct[1-9A-HJ-NP-Za-km-z]{44})\s+([a-zA-Z0-9_]+)(?:\s+(\[.*\]))?$/i);
  if (circleViewMatch) {
    const [, circleId, method, paramsJson] = circleViewMatch;
    return {
      action: 'circle_view',
      circle_id: circleId,
      method,
      params: paramsJson ? JSON.parse(paramsJson) : []
    };
  }

  const circleCallMatch = text.match(/^(?:call|invoke|exec)\s+circle\s+(oct[1-9A-HJ-NP-Za-km-z]{44})\s+([a-zA-Z0-9_]+)(?:\s+(\[.*\]))?(?:\s+from\s+([a-zA-Z0-9_./-]+))?$/i);
  if (circleCallMatch) {
    const [, circleId, method, paramsJson, walletHint] = circleCallMatch;
    return {
      action: 'circle_call',
      circle_id: circleId,
      method,
      params: paramsJson ? JSON.parse(paramsJson) : [],
      wallet: walletHint || 'octra',
      reason: text
    };
  }

  const signMatch = text.match(/^sign(?:\s+(?:with|using)\s+([a-zA-Z0-9_./-]+))?\s*:\s*(.+)$/i);
  if (signMatch) {
    return {
      action: 'sign',
      wallet: signMatch[1] || 'octra',
      message: signMatch[2].trim(),
      reason: text
    };
  }

  const hfMatch = text.match(/^(?:handoff|assign|delegate|ask)\s+(?:to\s+)?(claude\s+code|claude-code|claude|codex|kimi|antigravity|agy|any)(?:\s+to|\s*[:,-])?\s+(.+)$/i);
  if (hfMatch) {
    const toAgent = AGENT_ALIASES[hfMatch[1].toLowerCase().replace(/\s+/g, ' ')];
    const body = hfMatch[2].trim();
    if (toAgent && body) {
      return {
        action: 'handoff_create',
        to_agent: toAgent,
        title: body.slice(0, 80),
        summary: body
      };
    }
  }

  const memMatch = text.match(/^(?:remember|save\s+memory|store\s+context|note)\s+([a-zA-Z0-9_./-]+)\s*[:=-]\s*(.+)$/i);
  if (memMatch) {
    return {
      action: 'ctx_put',
      slot: memMatch[1].trim(),
      body: memMatch[2].trim()
    };
  }

  const approveMatch = text.match(/^approve\s+#?(\d+)$/i);
  if (approveMatch) {
    return { action: 'approve_proposal', id: Number(approveMatch[1]) };
  }
  const rejectMatch = text.match(/^reject\s+#?(\d+)(?:\s+(.+))?$/i);
  if (rejectMatch) {
    return { action: 'reject_proposal', id: Number(rejectMatch[1]), reason: (rejectMatch[2] || 'rejected by owner').trim() };
  }

  const balOneMatch = text.match(/^(?:check\s+)?balance(?:\s+(?:of|for))?\s+([a-zA-Z0-9_./-]+)$/i);
  if (balOneMatch && !/^(all|wallets|everything|mine)$/i.test(balOneMatch[1])) {
    return { action: 'balance', wallet: balOneMatch[1].trim() };
  }
  if (/^(?:what(?:'s|\s+is)\s+)?(?:my\s+)?(?:check\s+)?(?:all\s+)?balances?\??$/i.test(text) || /^(?:portfolio|my\s+balances?)$/i.test(text)) {
    return { action: 'balances_all' };
  }
  if (/^(?:what(?:'s|\s+is)\s+)?(?:show\s+)?(?:my\s+)?(?:octra\s+)?address(?:es)?\??$/i.test(text)) {
    return { action: 'address' };
  }
  if (/^(?:list|show)\s+wallets?$/i.test(text) || /^wallets?$/i.test(text)) {
    return { action: 'list_wallets' };
  }
  if (/^(?:list|show)\s+handoffs?$/i.test(text) || /^handoffs?$/i.test(text)) {
    return { action: 'list_handoffs' };
  }
  if (/^(?:list|show)\s+(?:memory|contexts?|notes?)$/i.test(text) || /^memory$/i.test(text)) {
    return { action: 'list_contexts' };
  }
  if (/^(?:pending\s+)?(?:approvals?|proposals?)$/i.test(text)) {
    return { action: 'list_proposals' };
  }
  if (/^(?:status|workspace\s+status|cloud\s+status|info)$/i.test(text)) {
    return { action: 'status' };
  }

  throw new Error(
    `could not parse intent "${text}". Try: "send 2 oct to <addr|name>", "send 0.01 eth on base to 0x...", "send 0.1 sol to <addr>", "check balances", "my address", "handoff to codex: <task>", "remember projects/app: <note>", "view circle <id> get_meta", or "sign with octra: <msg>"`
  );
}

export function tryParseIntent(rawText) {
  try {
    return parseIntent(rawText);
  } catch {
    return null;
  }
}

async function pickWalletForChain(client, chainName, preferredWallet = '') {
  if (preferredWallet) return preferredWallet;
  const ch = normalizeChain(chainName);
  if (ch.family === 'octra') return 'octra';

  const wl = await client.listWallets();
  const exact = wl.wallets.find((w) => w.chain === ch.id && w.has_signer !== false);
  if (exact) return exact.name;
  const sameFamily = wl.wallets.find((w) => normalizeChain(w.chain).family === ch.family && w.has_signer !== false);
  if (sameFamily) return sameFamily.name;
  throw new Error(`no signer wallet found for ${ch.id} (import or generate a ${ch.id} wallet first)`);
}

export async function executeIntent(client, rawText, { agent = 'owner', proposeTx = null, proposeSign = null, listProposals = null, approveProposal = null, rejectProposal = null } = {}) {
  const parsed = parseIntent(rawText);

  if (parsed.action === 'status') {
    return { ok: true, intent: parsed, result: await client.getStatus() };
  }
  if (parsed.action === 'address') {
    const wl = await client.listWallets();
    return {
      ok: true,
      intent: parsed,
      result: {
        circle_id: client.circleId,
        primary_wallet: wl.primary_wallet || client.primaryOctraWalletMeta(),
        wallets: wl.wallets || []
      }
    };
  }
  if (parsed.action === 'approve_proposal') {
    if (!approveProposal) throw new Error('approvals require an unlocked session daemon (use "octra wallet approve <id>")');
    return { ok: true, intent: parsed, result: await approveProposal(parsed.id) };
  }
  if (parsed.action === 'reject_proposal') {
    if (!rejectProposal) throw new Error('approvals require an unlocked session daemon (use "octra wallet reject <id>")');
    return { ok: true, intent: parsed, result: await rejectProposal(parsed.id, parsed.reason) };
  }
  if (parsed.action === 'list_wallets') {
    return { ok: true, intent: parsed, result: await client.listWallets() };
  }
  if (parsed.action === 'list_handoffs') {
    return { ok: true, intent: parsed, result: await client.listHandoffs({ status: 'all', limit: 20 }) };
  }
  if (parsed.action === 'list_contexts') {
    return { ok: true, intent: parsed, result: await client.listContexts({ limit: 20 }) };
  }
  if (parsed.action === 'list_proposals') {
    if (!listProposals) return { ok: true, intent: parsed, result: { total: 0, proposals: [] } };
    return { ok: true, intent: parsed, result: await listProposals() };
  }
  if (parsed.action === 'balance') {
    return { ok: true, intent: parsed, result: await client.getWalletBalance(parsed.wallet) };
  }
  if (parsed.action === 'balances_all') {
    const wl = await client.listWallets();
    const names = ['octra', ...wl.wallets.map((w) => w.name)];
    const results = await Promise.all(names.map(async (name) => {
      try { return await client.getWalletBalance(name); }
      catch (err) { return { name, error: err.message || String(err) }; }
    }));
    return { ok: true, intent: parsed, result: { balances: results } };
  }
  if (parsed.action === 'circle_view') {
    const res = await client.rpc.viewJson(parsed.circle_id, parsed.method, parsed.params, client.signer);
    return { ok: true, intent: parsed, result: res };
  }
  if (parsed.action === 'handoff_create') {
    const res = await client.createHandoff({
      fromAgent: agent || client.handle || 'owner',
      toAgent: parsed.to_agent,
      title: parsed.title,
      summary: parsed.summary
    });
    return { ok: true, intent: parsed, result: res };
  }
  if (parsed.action === 'ctx_put') {
    const res = await client.putContext({
      slot: parsed.slot,
      title: parsed.slot,
      body: parsed.body,
      agent: agent || client.handle || 'owner'
    });
    return { ok: true, intent: parsed, result: res };
  }
  if (parsed.action === 'send') {
    const walletName = await pickWalletForChain(client, parsed.chain, parsed.wallet);
    const txParams = {
      name: walletName,
      to: parsed.to,
      amount: parsed.amount,
      data: parsed.data || '0x',
      agent,
      reason: parsed.reason
    };
    if (proposeTx) {
      return { ok: true, intent: parsed, requires_approval: true, result: await proposeTx(txParams) };
    }
    const prep = await client.prepareWalletTx(txParams);
    return { ok: true, intent: parsed, requires_approval: true, prepared: prep };
  }
  if (parsed.action === 'circle_call') {
    const txParams = {
      name: parsed.wallet || 'octra',
      to: parsed.circle_id,
      method: parsed.method,
      params: parsed.params,
      agent,
      reason: parsed.reason
    };
    if (proposeTx) {
      return { ok: true, intent: parsed, requires_approval: true, result: await proposeTx(txParams) };
    }
    const prep = await client.prepareWalletTx(txParams);
    return { ok: true, intent: parsed, requires_approval: true, prepared: prep };
  }
  if (parsed.action === 'sign') {
    const signParams = { name: parsed.wallet || 'octra', message: parsed.message, agent, reason: parsed.reason };
    if (proposeSign) {
      return { ok: true, intent: parsed, requires_approval: true, result: await proposeSign(signParams) };
    }
    return { ok: true, intent: parsed, requires_approval: true, prepared_sign: signParams };
  }

  throw new Error(`unsupported intent action: ${parsed.action}`);
}
