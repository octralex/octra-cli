import { resolveAgentId } from './agent-names.mjs';
import { CHAT_SESSION_SLOT, isChatSyncSlot, isReservedSystemSlot } from './client.mjs';
import { isPrimaryWalletAlias, normalizeChain } from './wallets.mjs';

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

export function guidedSend(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const partial = text.match(/^(\d+(?:\.\d+)?|\.\d+)\s*([a-z]+)$/i);
  if (partial && Object.hasOwn(ASSET_TO_CHAIN, partial[2].toLowerCase())) {
    const asset = partial[2].toUpperCase();
    return { amount: partial[1], intent: { asset, chain: ASSET_TO_CHAIN[asset.toLowerCase()] } };
  }
  const parts = text.split(/\s+/);
  const amount = s => /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(s);
  if (parts.length === 1 && amount(text)) return { amount: text };
  if (parts.length === 1 || (parts.length === 2 && amount(parts[0]) !== amount(parts[1]))) {
    const [to, value] = amount(parts[0]) ? [parts[1], parts[0]] : parts;
    if (/^(?:on|via|from|to|data|with)$/i.test(to)) throw new Error('enter a recipient or type /send to start');
    const family = /\.eth$/i.test(to) || /^0x[0-9a-fA-F]{40}$/.test(to) ? 'evm'
      : /\.sol$/i.test(to) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(to) ? 'solana'
      : /^oct[1-9A-HJ-NP-Za-km-z]{44}$/.test(to) ? 'octra' : '';
    return { to, family, amount: value };
  }
  const intent = parseIntent('send ' + text);
  if (intent.action !== 'send') throw new Error('use /send for a guided transfer');
  return { intent, to: intent.to, amount: intent.amount, data: intent.data === '0x' ? undefined : intent.data };
}

export function parseIntent(rawText) {
  let text = String(rawText || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith('\'') && text.endsWith('\''))) {
    text = text.slice(1, -1).trim();
  }
  if (!text) throw new Error('intent text required');

  const normNum = (s) => (s.startsWith('.') ? '0' + s : s);
  const cleanTarget = (s) => String(s || '').replace(/^["'`]+|["'`.,;!?]+$/g, '');

  const parsePreMods = (raw) => {
    let chainHint = '', walletHint = '', rest = String(raw || '').trim();
    while (rest) {
      const m = rest.match(/^(on|via|from)\s+(\S+)(?:\s+([\s\S]+))?$/i);
      if (!m) break;
      const k = m[1].toLowerCase();
      if (k === 'from') {
        if (walletHint) throw new Error('specify one sending wallet');
        walletHint = m[2];
      } else {
        if (chainHint) throw new Error('specify one transfer network');
        chainHint = m[2];
      }
      rest = (m[3] || '').trim();
    }
    return { chainHint, walletHint };
  };

  const tryChain = (v) => {
    try { return normalizeChain(v); } catch { return null; }
  };

  const buildSend = (amountRaw, assetRaw, preModsRaw, toRaw, extra) => {
    const amount = normNum(amountRaw);
    const to = cleanTarget(toRaw);
    if (!to) throw new Error('recipient address or wallet required');
    let { chainHint, walletHint } = parsePreMods(preModsRaw);
    let callData = '';
    let note = String(extra || '').trim();
    while (note) {
      const mod = note.match(/^(on|via|from|with\s+data|data)(?:\s+([\s\S]+))?$/i);
      if (!mod) break;
      const key = mod[1].toLowerCase().replace(/\s+/g, ' ');
      const tail = (mod[2] || '').trim();
      if (!tail) {
        if (key === 'from') throw new Error('missing wallet name after "from"');
        if (key === 'on' || key === 'via') throw new Error(`missing network name after "${key}"`);
        throw new Error(`missing hex call data after "${key}"`);
      }
      const [, value, rest = ''] = tail.match(/^(\S+)(?:\s+([\s\S]+))?$/);
      if (key === 'from') {
        if (/^(?:on|via|from|to|data|with)$/i.test(value)) throw new Error('missing wallet name after "from"');
        if (walletHint) throw new Error('specify one sending wallet');
        walletHint = value;
      } else if (key === 'on' || key === 'via') {
        if (/^(?:on|via|from|to|data|with)$/i.test(value)) throw new Error(`missing network name after "${key}"`);
        if (chainHint) throw new Error('specify one transfer network');
        chainHint = value;
      } else {
        if (!/^0x[0-9a-fA-F]+$/i.test(value)) throw new Error('invalid hex call data (expected 0x...)');
        if (callData) throw new Error('specify one call data payload');
        callData = value;
      }
      note = rest.trim();
    }
    if (note) {
      if (/(?:^|\s)(?:with\s+)?data\s+0x[0-9a-fA-F]+\b/i.test(note)) {
        throw new Error('place "with data 0x..." directly after the recipient, network, or wallet');
      }
      if (/(?:^|\s)(?:from|on|via)\s*$/i.test(note)) {
        throw new Error('incomplete routing modifier at end of transfer; place network or wallet routing before the reason');
      }
      const viaMatch = note.match(/(?:^|\s)(via\s+(\S+))/i);
      if (viaMatch) {
        throw new Error(`place network routing ("${viaMatch[1]}") directly after the amount or recipient, before the reason`);
      }
      for (const m of note.matchAll(/(?:^|\s)(on\s+([a-zA-Z0-9_-]+))/gi)) {
        if (tryChain(m[2])) {
          throw new Error(`place network routing ("${m[1]}") directly after the amount or recipient, before the reason`);
        }
      }
      const trailFrom = note.match(/(?:^|\s)(from\s+([a-zA-Z0-9_./-]+))$/i);
      if (trailFrom) {
        throw new Error(`place wallet routing ("${trailFrom[1]}") directly after the amount or recipient, before the reason`);
      }
      const midFromMod = note.match(/(?:^|\s)(from\s+([a-zA-Z0-9_./-]+))\s+(?:on|via|with\s+data|data)\b/i);
      if (midFromMod) {
        throw new Error(`place wallet routing ("${midFromMod[1]}") directly after the amount or recipient, before the reason`);
      }
    }
    const assetKey = assetRaw.toLowerCase();
    const assetChain = Object.hasOwn(ASSET_TO_CHAIN, assetKey) && ASSET_TO_CHAIN[assetKey];
    if (!assetChain) throw new Error('unsupported asset. try OCT, ETH or SOL');
    const mappedChain = chainHint ? normalizeChain(chainHint).id : assetChain;
    if (normalizeChain(assetChain).unit !== normalizeChain(mappedChain).unit) {
      throw new Error(assetRaw.toUpperCase() + ' is not the native asset on ' + mappedChain);
    }
    if (callData && normalizeChain(mappedChain).family !== 'evm') throw new Error('call data requires an EVM wallet');
    return {
      action: 'send',
      amount,
      asset: assetRaw.toUpperCase(),
      chain: mappedChain,
      ...(chainHint ? { explicit_chain: true } : {}),
      wallet: walletHint || '',
      to,
      data: callData || '0x',
      reason: note ? note.trim() : text
    };
  };

  const lead = '(?:(?:please|can\\s+you|could\\s+you)\\s+)?(?:send|transfer|pay)';
  const amtPat = '((?:\\d+(?:\\.\\d+)?)|(?:\\.\\d+))\\s*([a-zA-Z][a-zA-Z0-9_-]*)';
  const preModPat = '((?:\\s+(?:(?:on|via)\\s+[a-zA-Z0-9_-]+|from\\s+[a-zA-Z0-9_./-]+))*)';
  const sendMatch = text.match(new RegExp(
    `^${lead}\\s+${amtPat}${preModPat}\\s+to\\s+([^\\s]+)(?:\\s+([\\s\\S]+))?$`,
    'i'
  ));
  if (sendMatch) {
    return buildSend(sendMatch[1], sendMatch[2], sendMatch[3], sendMatch[4], sendMatch[5]);
  }

  const sendDirectAddr = text.match(new RegExp(
    `^${lead}\\s+${amtPat}${preModPat}\\s+(oct[1-9A-HJ-NP-Za-km-z]{44}|0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|[a-zA-Z0-9_.-]+\\.(?:eth|sol))(?:\\s+([\\s\\S]+))?$`,
    'i'
  ));
  if (sendDirectAddr) {
    return buildSend(sendDirectAddr[1], sendDirectAddr[2], sendDirectAddr[3], sendDirectAddr[4], sendDirectAddr[5]);
  }

  const sendSwapped = text.match(new RegExp(
    `^${lead}\\s+(?:to\\s+)?([^\\s]+)\\s+${amtPat}(?:\\s+([\\s\\S]+))?$`,
    'i'
  ));
  if (sendSwapped && !/^\d/.test(sendSwapped[1])) {
    return buildSend(sendSwapped[2], sendSwapped[3], '', sendSwapped[1], sendSwapped[4]);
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

  const hfMatch = text.match(/^(?:handoff|assign|delegate|ask)\s+(?:to\s+)?(claude\s+code|claude-code|claude|codex|kimi|antigravity|agy|gemini|any)(?:\s+to|\s*[:,-])?\s+(.+)$/i);
  if (hfMatch) {
    const toAgent = resolveAgentId(hfMatch[1].replace(/\s+/g, ' '), false);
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
  if (/^(?:check\s+)?balances?\s+(?:all|wallets|everything|mine)$/i.test(text) || /^(?:what(?:'s|\s+is)\s+)?(?:my\s+)?(?:check\s+)?(?:all\s+)?balances?\??$/i.test(text) || /^(?:portfolio|my\s+balances?)$/i.test(text)) {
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
    `could not parse intent "${text}". try: "send 2 oct to <addr|name>", "send 0.01 eth on base to 0x...", "send 0.1 sol to <addr>", "check balances", "my address", "handoff to codex: <task>", "remember projects/app: <note>", "view circle <id> get_meta", or "sign with octra: <msg>"`
  );
}

export function tryParseIntent(rawText) {
  try {
    return parseIntent(rawText);
  } catch {
    return null;
  }
}

export function findWallet(wallets, name) {
  const key = String(name).trim().toLowerCase();
  return wallets.find(w => !w.is_primary && w.name?.toLowerCase() === key) ||
    (isPrimaryWalletAlias(key) ? wallets.find(w => w.is_primary) : undefined);
}

export async function signatureReview(client, name, message) {
  const full = await client.getSecret(name, { callerRole: 'owner' });
  let meta;
  if (full?.kind === 'wallet') {
    if (!String(full.value || '').trim()) throw new Error('wallet "' + full.name + '" is watch-only (no signing key stored)');
    meta = full;
  } else if (isPrimaryWalletAlias(name)) {
    meta = client.primaryOctraWalletMeta();
  } else {
    throw new Error('wallet "' + name + '" not found');
  }
  const msg = String(message ?? '');
  if (!msg) throw new Error('message required for signature proposal');
  return { kind: 'sign', wallet: meta.name, chain: meta.chain, address: meta.address, message: msg };
}

function transferRoute(parsed) {
  const ch = normalizeChain(parsed.chain);
  const usePrimary = !parsed.wallet && ch.family === 'octra' && !parsed.explicit_chain;
  const hints = parsed.wallet ? [] : [...String(parsed.reason || '').matchAll(/(?:^|\s)(from\s+([a-zA-Z0-9_./-]+))/gi)];
  return { ch, usePrimary, hints };
}

export function transferWallets(parsed, all) {
  const { ch, usePrimary, hints } = transferRoute(parsed);
  for (const [, phrase, name] of hints) {
    if (findWallet(all, name)) {
      throw new Error(`place wallet routing ("${phrase}") directly after the amount or recipient, before the reason`);
    }
  }
  if (usePrimary) {
    const primary = all.find(w => w.is_primary && !w.locked && w.has_signer !== false);
    if (!primary) throw new Error('primary octra wallet unavailable');
    return [primary];
  }
  if (parsed.wallet) {
    const w = findWallet(all, parsed.wallet);
    if (!w) throw new Error('wallet "' + parsed.wallet + '" not found');
    if (w.locked || w.has_signer === false) throw new Error('no signing wallet named ' + parsed.wallet);
    const actual = normalizeChain(w.chain);
    const explicit = parsed.explicit_chain || !['OCT', 'OCTRA', 'ETH', 'ETHEREUM', 'SOL', 'SOLANA'].includes(parsed.asset);
    if (actual.unit !== ch.unit || (explicit && actual.id !== ch.id)) {
      throw new Error(w.name + ' is on ' + actual.id + '. choose a ' + ch.id + ' wallet.');
    }
    return [w];
  }
  const exact = all.filter(w => w.chain === ch.id && !w.locked && w.has_signer !== false);
  if (exact.length) return exact;
  throw new Error('no signing wallet on ' + ch.id + '. add a wallet on this network first.');
}

async function pickWalletForChain(client, parsed) {
  const { usePrimary, hints } = transferRoute(parsed);
  if (usePrimary && !hints.length) return 'octra';
  const wl = await client.listWallets();
  const primary = wl.primary_wallet || client.primaryOctraWalletMeta?.();
  const wallets = [primary && { ...primary, is_primary: true }, ...wl.wallets].filter(Boolean);
  return transferWallets(parsed, wallets)[0].name;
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
    const lowSlot = String(parsed.slot || '').trim().toLowerCase();
    if (isReservedSystemSlot(lowSlot) || isChatSyncSlot(lowSlot) || lowSlot === CHAT_SESSION_SLOT) {
      throw new Error(`slot "${parsed.slot}" is reserved`);
    }
    const res = await client.putContext({
      slot: parsed.slot,
      title: parsed.slot,
      body: parsed.body,
      agent: agent || client.handle || 'owner'
    });
    return { ok: true, intent: parsed, result: res };
  }
  if (parsed.action === 'send') {
    const walletName = await pickWalletForChain(client, parsed);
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
