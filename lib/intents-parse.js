import { resolveAgentId } from './agent-names.js';
import { parseJson, ValidationError } from './errors.js';
import { normalizeChain } from './wallets.js';
const ASSET_TO_CHAIN = Object.fromEntries(
  'oct octra|octra octra|eth evm|ethereum evm|base base|arb arbitrum|arbitrum arbitrum|sepolia sepolia|sol solana|solana solana'
    .split('|')
    .map(e => e.split(' '))
);
const B58 = '[1-9A-HJ-NP-Za-km-z]';
const [OCT_ADDR, NAME] = [`oct${B58}{44}`, '[a-zA-Z0-9_./-]+'];
const LEAD = '(?:(?:please|can\\s+you|could\\s+you)\\s+)?(?:send|transfer|pay)';
const AMOUNT = '((?:\\d+(?:\\.\\d+)?)|(?:\\.\\d+))\\s*([a-zA-Z][a-zA-Z0-9_-]*)';
const ROUTING = `((?:\\s+(?:(?:on|via)\\s+[a-zA-Z0-9_-]+|from\\s+${NAME}))*)`;
const DIRECT_ADDR = `(${OCT_ADDR}|0x[0-9a-fA-F]{40}|${B58}{32,44}|[a-zA-Z0-9_.-]+\\.(?:eth|sol))`;
const TAIL = '(?:\\s+([\\s\\S]+))?$';
const SEND_TO = new RegExp(`^${LEAD}\\s+${AMOUNT}${ROUTING}\\s+to\\s+([^\\s]+)${TAIL}`, 'i');
const SEND_DIRECT = new RegExp(`^${LEAD}\\s+${AMOUNT}${ROUTING}\\s+${DIRECT_ADDR}${TAIL}`, 'i');
const SEND_SWAPPED = new RegExp(`^${LEAD}\\s+(?:to\\s+)?([^\\s]+)\\s+${AMOUNT}${TAIL}`, 'i');
const DIRECT_ADDR_RE = new RegExp(`^${DIRECT_ADDR}$`);
const CIRCLE_ARGS = `circle\\s+(${OCT_ADDR})\\s+([a-zA-Z0-9_]+)(?:\\s+(\\[[\\s\\S]*\\]))?`;
const CIRCLE_VIEW = new RegExp(`^(?:view|read|query)\\s+${CIRCLE_ARGS}$`, 'i');
const CIRCLE_CALL = new RegExp(`^(?:call|invoke|exec)\\s+${CIRCLE_ARGS}(?:\\s+from\\s+(${NAME}))?$`, 'i');
const PRIV_LEAD = '(?:(?:please|can\\s+you|could\\s+you)\\s+)?';
const PRIV_AMT = '((?:\\d+(?:\\.\\d+)?)|(?:\\.\\d+))(?:\\s*(?:oct|octra))?';
const PRIV_SHIELD = new RegExp(`^${PRIV_LEAD}(encrypt|shield|decrypt|unshield)\\s+${PRIV_AMT}${TAIL}`, 'i');
const PRIV_STEALTH_A = new RegExp(
  `^${PRIV_LEAD}stealth(?:\\s+(?:send|transfer|pay))?\\s+${PRIV_AMT}\\s+to\\s+([^\\s]+)${TAIL}`,
  'i'
);
const PRIV_STEALTH_B = new RegExp(
  `^${PRIV_LEAD}(?:send|transfer|pay)\\s+${PRIV_AMT}\\s+(?:stealth|privately)\\s+to\\s+([^\\s]+)${TAIL}`,
  'i'
);
const PRIV_STEALTH_C = new RegExp(
  `^${PRIV_LEAD}stealth(?:\\s+(?:send|transfer|pay))?\\s+${PRIV_AMT}\\s+(${OCT_ADDR})${TAIL}`,
  'i'
);
const PRIV_CLAIM = new RegExp(
  `^${PRIV_LEAD}claim(?:\\s+(?:incoming\\s+)?stealth(?:\\s+(?:outputs?|transfers?))?)?(?:\\s+(all|#?\\d+))?${TAIL}`,
  'i'
);
const PRIV_KEY = new RegExp(
  `^${PRIV_LEAD}(?:(register|upgrade|refresh)\\s+pvac(?:\\s+key)?|pvac\\s+(register|upgrade|key[-_\\s]?switch|refresh))$`,
  'i'
);
const SIGN = /^sign(?:\s+(?:with|using)\s+([a-zA-Z0-9_./-]+))?\s*:\s*([\s\S]+)$/i;
const HANDOFF =
  /^(?:handoff|assign|delegate|ask)\s+(?:to\s+)?(claude\s+code|claude-code|claude|codex|kimi|antigravity|agy|gemini|any)(?:\s+to|\s*[:,-])?\s+([\s\S]+)$/i;
const REMEMBER = /^(?:remember|save\s+memory|store\s+context|note)\s+([a-zA-Z0-9_./-]+)\s*[:=-]\s*([\s\S]+)$/i;
const [ROUTING_WORD, AMOUNT_ONLY] = [/^(?:on|via|from|to|data|with)$/i, /^(?:\d+(?:\.\d+)?|\.\d+)$/];
const SIMPLE_INTENTS = [
  [/^(?:check\s+)?balances?\s+(?:all|wallets|everything|mine)$/i, 'balances_all'],
  [/^(?:what(?:'s|\s+is)\s+)?(?:my\s+)?(?:check\s+)?(?:all\s+)?balances?\??$/i, 'balances_all'],
  [/^(?:portfolio|my\s+balances?)$/i, 'balances_all'],
  [/^(?:what(?:'s|\s+is)\s+)?(?:show\s+)?(?:my\s+)?(?:octra\s+)?address(?:es)?\??$/i, 'address'],
  [/^(?:(?:list|show)\s+)?wallets?$/i, 'list_wallets'],
  [/^(?:(?:list|show)\s+)?handoffs?$/i, 'list_handoffs'],
  [/^(?:(?:list|show)\s+(?:memory|contexts?|notes?)|memory)$/i, 'list_contexts'],
  [/^(?:pending\s+)?(?:approvals?|proposals?)$/i, 'list_proposals'],
  [/^(?:status|workspace\s+status|cloud\s+status|info)$/i, 'status'],
  [
    /^(?:(?:please|can\s+you|could\s+you)\s+)?(?:back\s*up|backup)(?:\s+(?:my\s+|this\s+)?(?:local\s+)?(?:workspace|notes|wallet|data))?(?:\s+to\s+(?:an?\s+)?(?:encrypted\s+)?(?:octra\s+)?circle)?\??$/i,
    'backup_circle'
  ],
  [
    /^(?:(?:please|can\s+you|could\s+you)\s+)?(?:upgrade|graduate|migrate)(?:\s+(?:my\s+|this\s+)?(?:local\s+)?workspace)?\s+to\s+(?:an?\s+)?(?:encrypted\s+)?(?:octra\s+)?circle\??$/i,
    'backup_circle'
  ]
];
const fail = message => {
  throw new ValidationError(message);
};
const chainOf = name => normalizeChain(name);
function isChainName(name) {
  try {
    return Boolean(normalizeChain(name));
  } catch (err) {
    if (err instanceof ValidationError) return false;
    throw err;
  }
}
const jsonParams = text => (text ? parseJson(text, 'invalid JSON parameters', ValidationError) : []);
function addressFamily(to) {
  if (/\.eth$/i.test(to) || /^0x[0-9a-fA-F]{40}$/.test(to)) return 'evm';
  if (/\.sol$/i.test(to) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(to)) return 'solana';
  return /^oct[1-9A-HJ-NP-Za-km-z]{44}$/.test(to) ? 'octra' : '';
}
export function guidedSend(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const partial = text.match(/^(\d+(?:\.\d+)?|\.\d+)\s*([a-z]+)$/i);
  if (partial && Object.hasOwn(ASSET_TO_CHAIN, partial[2].toLowerCase())) {
    const chain = ASSET_TO_CHAIN[partial[2].toLowerCase()];
    return { amount: partial[1], intent: { asset: partial[2].toUpperCase(), chain } };
  }
  const parts = text.split(/\s+/);
  const isAmount = s => AMOUNT_ONLY.test(s);
  if (parts.length === 1 && isAmount(text)) return { amount: text };
  if (parts.length === 1 || (parts.length === 2 && isAmount(parts[0]) !== isAmount(parts[1]))) {
    const [to, amount] = isAmount(parts[0]) ? [parts[1], parts[0]] : parts;
    if (ROUTING_WORD.test(to)) fail('enter a recipient or type /send to start');
    return { to, family: addressFamily(to), amount };
  }
  const intent = parseIntent('send ' + text);
  if (intent.action !== 'send') fail('use /send for a guided transfer');
  const data = intent.data === '0x' ? undefined : intent.data;
  return { intent, to: intent.to, amount: intent.amount, data };
}
function routeSetter(route) {
  const set = (field, message) => value => {
    if (route[field]) fail(message);
    route[field] = value;
  };
  const chain = set('chain', 'specify one transfer network');
  return { on: chain, via: chain, from: set('wallet', 'specify one sending wallet') };
}
function readLeadingRouting(raw, setRoute) {
  let rest = String(raw || '').trim();
  while (rest) {
    const [, key, value, tail = ''] = rest.match(/^(on|via|from)\s+(\S+)(?:\s+([\s\S]+))?$/i);
    setRoute[key.toLowerCase()](value);
    rest = tail.trim();
  }
}
function readTrailingRouting(extra, route, setRoute) {
  let note = String(extra || '').trim();
  while (note) {
    const mod = note.match(/^(on|via|from|with\s+data|data)(?:\s+([\s\S]+))?$/i);
    if (!mod) return note;
    const key = mod[1].toLowerCase().replace(/\s+/g, ' ');
    const [, value = '', rest = ''] = (mod[2] || '').trim().match(/^(\S+)?(?:\s+([\s\S]+))?$/);
    if (setRoute[key]) {
      const missing = key === 'from' ? 'missing wallet name after "from"' : `missing network name after "${key}"`;
      if (!value || ROUTING_WORD.test(value)) fail(missing);
      setRoute[key](value);
    } else {
      if (!value) fail(`missing hex call data after "${key}"`);
      if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(value)) fail('invalid hex call data (expected 0x...)');
      if (route.data) fail('specify one call data payload');
      route.data = value;
    }
    note = rest.trim();
  }
  return note;
}
function rejectMisplacedRouting(note) {
  if (/(?:^|\s)(?:with\s+)?data\s+0x[0-9a-fA-F]+\b/i.test(note))
    fail('place "with data 0x..." directly after the recipient, network, or wallet');
  if (/(?:^|\s)(?:from|on|via)\s*$/i.test(note))
    fail('incomplete routing modifier at end of transfer, place network or wallet routing before the reason');
  const place = (kind, phrase) =>
    fail(`place ${kind} routing ("${phrase}") directly after the amount or recipient, before the reason`);
  const via = note.match(/(?:^|\s)(via\s+(\S+))/i);
  if (via) place('network', via[1]);
  for (const [, phrase, name] of note.matchAll(/(?:^|\s)(on\s+([a-zA-Z0-9_-]+))/gi))
    if (isChainName(name)) place('network', phrase);
  const from =
    note.match(/(?:^|\s)(from\s+([a-zA-Z0-9_./-]+))$/i) ||
    note.match(/(?:^|\s)(from\s+([a-zA-Z0-9_./-]+))\s+(?:on|via|with\s+data|data)\b/i);
  if (from) place('wallet', from[1]);
}
function buildSend(text, { amount, asset, before, to: target, after, swapped = false }) {
  const to = String(target || '').replace(/^["'`]+|["'`.,;!?]+$/g, '');
  if (!to || ROUTING_WORD.test(to)) fail('recipient address or wallet required');
  const route = { chain: '', wallet: '', data: '' };
  const setRoute = routeSetter(route);
  readLeadingRouting(before, setRoute);
  const note = readTrailingRouting(after, route, setRoute);
  if (swapped && /(?:^|\s)to\s+\S+/i.test(note))
    fail('ambiguous transfer order. use "send <amount> <asset> from <wallet> to <recipient>"');
  rejectMisplacedRouting(note);
  const assetKey = asset.toLowerCase();
  if (!Object.hasOwn(ASSET_TO_CHAIN, assetKey)) fail('unsupported asset. try OCT, ETH or SOL');
  const assetChain = ASSET_TO_CHAIN[assetKey];
  const chain = route.chain ? chainOf(route.chain).id : assetChain;
  if (chainOf(assetChain).unit !== chainOf(chain).unit) fail(asset.toUpperCase() + ' is not the native asset on ' + chain);
  if (route.data && chainOf(chain).family !== 'evm') fail('call data requires an EVM wallet');
  const amt = amount.startsWith('.') ? '0' + amount : amount;
  const head = { action: 'send', amount: amt, asset: asset.toUpperCase(), chain, ...(route.chain && { explicit_chain: true }) };
  return { ...head, wallet: route.wallet, to, data: route.data || '0x', reason: note || text };
}
function parseSend(text) {
  const ordered = text.match(SEND_TO) || text.match(SEND_DIRECT);
  if (ordered) {
    const [, amount, asset, before, to, after] = ordered;
    return buildSend(text, { amount, asset, before, to, after });
  }
  const swapped = text.match(SEND_SWAPPED);
  const targetToken = swapped ? swapped[1].replace(/^["'`]+|["'`.,;!?]+$/g, '') : '';
  if (!swapped || (!DIRECT_ADDR_RE.test(targetToken) && (AMOUNT_ONLY.test(targetToken) || /^\d/.test(targetToken)))) return null;
  const [, to, amount, asset, after] = swapped;
  return buildSend(text, { amount, asset, to, after, swapped: true });
}
function parsePrivacy(text) {
  const normAmt = a => (a.startsWith('.') ? '0' + a : a);
  const cleanTarget = t => String(t || '').replace(/^["'`]+|["'`.,;!?]+$/g, '');
  const shield = text.match(PRIV_SHIELD);
  if (shield) {
    const [, verb, amount, note] = shield;
    const trimmed = (note || '').trim();
    if (trimmed && !/^(?:for|because|reason|note|memo|balance|privately|now)\b/i.test(trimmed))
      fail('encrypted privacy actions support OCT only (try "encrypt 5 oct")');
    const op = /^(?:decrypt|unshield)$/i.test(verb) ? 'decrypt' : 'encrypt';
    return { action: 'privacy', op, amount: normAmt(amount), reason: (trimmed || text).trim() };
  }
  const stealth = text.match(PRIV_STEALTH_A) || text.match(PRIV_STEALTH_B) || text.match(PRIV_STEALTH_C);
  if (stealth) {
    const [, amount, target, note] = stealth;
    const to = cleanTarget(target);
    if (!to || ROUTING_WORD.test(to)) fail('recipient address, wallet, or member handle required');
    return { action: 'privacy', op: 'stealth', amount: normAmt(amount), to, reason: (note || text).trim() };
  }
  const key = text.match(PRIV_KEY);
  if (key) return { action: 'privacy', op: 'key_switch', refresh: /^refresh$/i.test(key[1] || key[2] || ''), reason: text };
  if (/^claim\s+handoff\b/i.test(text)) return null;
  const claim = text.match(PRIV_CLAIM);
  if (!claim) return null;
  const [, pick, extra] = claim;
  if (extra && !/^(?:stealth|outputs?|transfers?)$/i.test(extra.trim())) return null;
  let output_id = 0;
  if (pick && /^#?\d+$/.test(pick)) {
    output_id = Number(pick.replace(/^#/, ''));
    if (!Number.isSafeInteger(output_id) || output_id < 1) fail('stealth output ID must be a positive integer');
  }
  return { action: 'privacy', op: 'claim', ...(output_id ? { output_id } : {}), reason: text };
}
function parsePrivacyStrict(raw, text) {
  const clean = parsePrivacy(text);
  if (!clean) return null;
  if (raw === text) return clean;
  if (ZERO_WIDTH_RE.test(raw)) {
    const literal = parsePrivacy(raw);
    const same = Boolean(literal) && ['op', 'amount', 'to', 'output_id', 'refresh'].every(k => literal[k] === clean[k]);
    if (!same) fail('invisible characters are not allowed in privacy operation arguments');
  }
  return clean;
}
function parseCircle(text) {
  const view = text.match(CIRCLE_VIEW);
  const [, circleId, method, params, wallet] = view || text.match(CIRCLE_CALL) || [];
  if (!circleId) return null;
  const target = { circle_id: circleId, method, params: jsonParams(params) };
  if (view) return { action: 'circle_view', ...target };
  return { action: 'circle_call', ...target, wallet: wallet || 'octra', reason: text };
}
function parseRecord(text) {
  const sign = text.match(SIGN);
  if (sign) return { action: 'sign', wallet: sign[1] || 'octra', message: sign[2].trim(), reason: text };
  const handoff = text.match(HANDOFF);
  const summary = handoff?.[2].trim();
  if (summary) {
    const agent = resolveAgentId(handoff[1].replace(/\s+/g, ' '), false);
    return { action: 'handoff_create', to_agent: agent, title: summary.slice(0, 80), summary };
  }
  const memory = text.match(REMEMBER);
  if (memory) return { action: 'ctx_put', slot: memory[1].trim(), body: memory[2].trim() };
  const approve = text.match(/^approve\s+#?(\d+)$/i);
  if (approve) return { action: 'approve_proposal', id: Number(approve[1]) };
  const reject = text.match(/^reject\s+#?(\d+)(?:\s+(.+))?$/i);
  if (!reject) return null;
  return { action: 'reject_proposal', id: Number(reject[1]), reason: (reject[2] || 'rejected by owner').trim() };
}
function parseQuery(text) {
  const one = text.match(/^(?:check\s+)?balance(?:\s+(?:of|for))?\s+([a-zA-Z0-9_./-]+)$/i);
  if (one && !/^(all|wallets|everything|mine)$/i.test(one[1])) return { action: 'balance', wallet: one[1] };
  const simple = SIMPLE_INTENTS.find(([pattern]) => pattern.test(text));
  return simple ? { action: simple[1] } : null;
}
const stripOuterQuotes = s =>
  ['"', "'"].some(q => s.startsWith(q) && s.endsWith(q) && s.length >= 2) ? s.slice(1, -1).trim() : s;
const preserveRawText = rawText => stripOuterQuotes(String(rawText || '').trim());
const cleanText = rawText =>
  stripOuterQuotes(
    String(rawText || '')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
const ZERO_WIDTH_RE = /[\u200b-\u200d\ufeff]/;
const SEND_FIELDS = ['amount', 'asset', 'chain', 'wallet', 'to', 'data'];
function parseSendStrict(raw, text) {
  const clean = parseSend(text);
  if (!clean) return null;
  if (raw === text) return clean;
  const hasZw = ZERO_WIDTH_RE.test(raw);
  let literal = null;
  try {
    literal = parseSend(raw);
  } catch (err) {
    if (err instanceof ValidationError) {
      if (hasZw) fail('invisible characters are not allowed in transfer routing or arguments');
      return clean;
    }
    throw err;
  }
  const same = Boolean(literal) && SEND_FIELDS.every(k => literal[k] === clean[k]);
  if (hasZw && !same) fail('invisible characters are not allowed in transfer routing or arguments');
  return same ? { ...clean, reason: literal.reason } : clean;
}
export function parseIntent(rawText) {
  const [raw, text] = [preserveRawText(rawText), cleanText(rawText)];
  if (!text) fail('intent text required');
  const parsed =
    parsePrivacyStrict(raw, text) || parseSendStrict(raw, text) || parseCircle(raw) || parseRecord(raw) || parseQuery(text);
  if (parsed) return parsed;
  return fail(
    `could not parse intent "${text}". try: "send 2 oct to <addr|name>", "encrypt 1 oct", "decrypt 1 oct", "stealth 1 oct to <addr|name>", "claim stealth", "backup workspace", "check balances", "my address", "handoff to codex: <task>", "remember projects/app: <note>", "view circle <id> get_meta", or "sign with octra: <msg>"`
  );
}
export function tryParseIntent(rawText, onReject = null) {
  try {
    return parseIntent(rawText);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    onReject?.(err);
    return null;
  }
}
