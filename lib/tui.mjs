import readline from 'node:readline';
import { AGENT_IDS, agentDisplayName, connectAgent, inspectAllAgents, launchAgent, resolveAgentId, unwireAgentIntegration } from './agents.mjs';
import { executeIntent, tryParseIntent } from './intents.mjs';
import { pingSession, sessionCall } from './session.mjs';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inv: '\x1b[7m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m'
};

const BOOL_FLAGS = new Set([
  'all', 'pin', 'claim', 'print', 'login', 'skip-login', 'raw', 'force',
  'watch-only', 'yes', 'json', 'devnet', 'mainnet', 'archive'
]);

const SIGNER_CHAINS = [
  { value: 'base', label: 'base (eth l2)', hint: 'chain 8453, evm' },
  { value: 'evm', label: 'ethereum mainnet (eth)', hint: 'chain 1, evm' },
  { value: 'arbitrum', label: 'arbitrum one (eth l2)', hint: 'chain 42161, evm' },
  { value: 'sepolia', label: 'ethereum sepolia (testnet)', hint: 'chain 11155111, evm' },
  { value: 'solana', label: 'solana mainnet (sol)', hint: 'ed25519 + spl tokens' },
  { value: 'solana-devnet', label: 'solana devnet (test sol)', hint: 'ed25519 devnet' },
  { value: 'octra', label: 'octra mainnet (oct)', hint: 'ed25519 native' },
  { value: 'octra-devnet', label: 'octra devnet (test oct)', hint: 'ed25519 devnet' }
];

const ALL_WATCH_CHAINS = [
  ...SIGNER_CHAINS,
  { value: 'btc', label: 'bitcoin (btc)', hint: 'watch-only address' }
];

const POLICY_OPTIONS = [
  { value: 'owner-only', label: 'owner-only (recommended)', hint: 'hidden from all ai agents & mcp' },
  { value: 'env-only', label: 'env-only (ram injection)', hint: 'inject via octra exec, hidden from llm' },
  { value: 'agent-readable', label: 'agent-readable', hint: 'explicit opt-in for non-sensitive dev tokens' }
];

const AGENT_TARGET_OPTIONS = [
  { value: 'any', label: 'any available agent', hint: 'claude code, codex, kimi, or antigravity' },
  { value: 'claude', label: 'claude code', hint: 'anthropic mcp lane' },
  { value: 'codex', label: 'codex', hint: 'openai mcp lane' },
  { value: 'agy', label: 'antigravity', hint: 'google mcp lane' },
  { value: 'kimi', label: 'kimi', hint: 'skill + cli lane' }
];

const PRIORITY_OPTIONS = [
  { value: 'normal', label: 'normal', hint: 'standard queue priority' },
  { value: 'high', label: 'high', hint: 'prioritize next session' },
  { value: 'urgent', label: 'urgent', hint: 'immediate attention' },
  { value: 'low', label: 'low', hint: 'background / whenever free' }
];

const SLASH_COMMANDS = [
  { cmd: '/send', desc: 'guided transfer (oct, eth, base, arbitrum, solana)' },
  { cmd: '/wallet', desc: 'open wallets & secrets vault (or /wallet import|new|watch)' },
  { cmd: '/memory', desc: 'open encrypted memory notes (or /memory new)' },
  { cmd: '/handoffs', desc: 'open cross-agent handoffs (or /handoffs new)' },
  { cmd: '/approvals', desc: 'review pending agent transactions & signatures' },
  { cmd: '/agents', desc: 'inspect, connect, or launch claude code, codex, kimi, antigravity' },
  { cmd: '/agent', desc: 'set default chat agent: /agent claude|codex|kimi|antigravity' },
  { cmd: '/claude', desc: 'launch interactive claude code (or /claude <prompt>)' },
  { cmd: '/codex', desc: 'launch interactive codex (or /codex <prompt>)' },
  { cmd: '/kimi', desc: 'launch interactive kimi (or /kimi <prompt>)' },
  { cmd: '/antigravity', desc: 'launch interactive antigravity (or /antigravity <prompt>)' },
  { cmd: '/secret', desc: 'store a new encrypted secret in the vault' },
  { cmd: '/settings', desc: 'members, withdraw oct, change password, rotate key' },
  { cmd: '/refresh', desc: 'sync latest circle state & balances' },
  { cmd: '/clear', desc: 'clear prompt history feed' },
  { cmd: '/help', desc: 'show built-in intents and slash commands' },
  { cmd: '/lock', desc: 'lock ram session daemon and exit' },
  { cmd: '/quit', desc: 'exit octra cli' }
];

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(s) {
  return String(s ?? '').replace(ANSI_RE, '');
}

function visLen(s) {
  return [...stripAnsi(s)].length;
}

function clipStr(s, maxW) {
  if (maxW <= 0) return '';
  const plain = stripAnsi(s);
  const chars = [...plain];
  if (chars.length <= maxW) return plain;
  if (maxW === 1) return chars[0];
  return chars.slice(0, maxW - 1).join('') + '…';
}

function padRight(s, width) {
  const len = visLen(s);
  if (len >= width) return s;
  return s + ' '.repeat(width - len);
}

function fitLine(s, width) {
  if (visLen(s) <= width) return s;
  return clipStr(s, width);
}

function shortAddr(addr, head = 10, tail = 6) {
  const s = String(addr || '');
  if (s.length <= head + tail + 3) return s;
  return `${s.slice(0, head)}...${s.slice(-tail)}`;
}

function wrapText(text, width) {
  const w = Math.max(12, width);
  const out = [];
  for (const rawLine of String(text ?? '').split('\n')) {
    if (!rawLine) { out.push(''); continue; }
    let line = rawLine;
    while ([...line].length > w) {
      let cut = w;
      const slice = [...line].slice(0, w).join('');
      const sp = slice.lastIndexOf(' ');
      if (sp > Math.floor(w * 0.45)) cut = sp;
      out.push([...line].slice(0, cut).join(''));
      line = [...line].slice(cut).join('').replace(/^\s+/, '');
    }
    out.push(line);
  }
  return out;
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export function clearScreen() {
  if (process.stdout.isTTY) {
    process.stdout.write('\x1b[2J\x1b[H');
  }
}

export function renderOctraEmblem({ version = '', subtitle = '', meta = '' } = {}) {
  const v = version ? `  ${C.dim}v${version}${C.reset}` : '';
  const sub = subtitle || 'encrypted onchain workspace · wallet · agents';
  const lines = [
    '',
    `      ${C.dim}╭───────╮${C.reset}`,
    `     ${C.dim}╱  ╭───╮  ╲${C.reset}     ${C.bold}octra cli${C.reset}${v}`,
    `    ${C.dim}│  │${C.reset}  ${C.bold}●${C.reset}  ${C.dim}│  │${C.reset}    ${sub}`,
    `     ${C.dim}╲  ╰───╯  ╱${C.reset}     ${C.dim}${meta}${C.reset}`,
    `      ${C.dim}╰───────╯${C.reset}`,
    ''
  ];
  return lines;
}

export function printUnlockPortal({ version = '', workspace = '', network = '', circleId = '' } = {}) {
  clearScreen();
  const metaParts = [];
  if (workspace) metaParts.push(workspace);
  if (network) metaParts.push(network);
  if (circleId) metaParts.push(`circle ${shortAddr(circleId, 10, 6)}`);
  const lines = renderOctraEmblem({
    version,
    subtitle: 'encrypted onchain workspace · wallet · agents',
    meta: metaParts.join(' · ')
  });
  for (const ln of lines) console.log(ln);
  console.log(`  ${C.dim}${'─'.repeat(64)}${C.reset}`);
  console.log('');
}

export function startInlineSpinner(label) {
  if (!process.stdout.isTTY) return { stop() {} };
  let idx = 0;
  process.stdout.write(`\x1b[?25l  ${SPINNER_FRAMES[0]} ${C.dim}${label}${C.reset}`);
  const t = setInterval(() => {
    idx = (idx + 1) % SPINNER_FRAMES.length;
    process.stdout.write(`\r\x1b[K  ${SPINNER_FRAMES[idx]} ${C.dim}${label}${C.reset}`);
  }, 80);
  if (t.unref) t.unref();
  return {
    stop(finalMsg = '') {
      clearInterval(t);
      process.stdout.write('\r\x1b[K\x1b[?25h');
      if (finalMsg) console.log(`  ${finalMsg}`);
    }
  };
}

export function promptPassword(label = 'workspace password: ') {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { data += c; });
      process.stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')));
      process.stdin.resume();
      return;
    }
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(label);
    let pass = '';
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    const onData = (buf) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          resolve(pass);
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          reject(new Error('cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (pass.length > 0) {
            pass = pass.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        pass += ch;
        stdout.write('•');
      }
    };
    stdin.on('data', onData);
  });
}

function splitShellArgs(line) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function parseMiniFlags(tokens) {
  const opts = {};
  const pos = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      if (eq > 2) {
        opts[t.slice(2, eq)] = t.slice(eq + 1);
        continue;
      }
      const k = t.slice(2);
      if (BOOL_FLAGS.has(k)) {
        opts[k] = true;
        continue;
      }
      const next = tokens[i + 1];
      if (!next || next.startsWith('--')) opts[k] = true;
      else { opts[k] = next; i++; }
    } else {
      pos.push(t);
    }
  }
  return { opts, pos };
}

function renderSubsBar(subs) {
  return subs.map((s) => {
    const icon = s.authenticated
      ? (s.wired ? `${C.green}●${C.reset}` : `${C.yellow}◐${C.reset}`)
      : `${C.red}○${C.reset}`;
    const state = !s.installed ? 'missing' : (!s.authenticated ? 'login' : (s.wired ? 'ready' : 'unwired'));
    return `${icon} ${C.bold}${agentDisplayName(s.id)}${C.reset}${C.dim}(${state})${C.reset}`;
  }).join('   ');
}

export async function renderDashboard(client) {
  const [st, ctxList, hfList, secList] = await Promise.all([
    client.getStatus(),
    client.listContexts({ page: 1, limit: 20, includeArchived: false }),
    client.listHandoffs({ status: 'all', limit: 20 }),
    client.listSecrets({ page: 1, limit: 30, includeArchived: false }).catch(() => ({ secrets: [] }))
  ]);
  const subs = inspectAllAgents();
  const sess = await pingSession();
  const openCnt = hfList.handoffs.filter((h) => h.status === 'open' || (h.status === 'claimed' && h.lease_expired)).length;
  const claimedCnt = hfList.handoffs.filter((h) => h.status === 'claimed' && !h.lease_expired).length;
  const walletCnt = (secList.secrets || []).filter((s) => s.kind === 'wallet').length;
  const secretCnt = (secList.secrets || []).length - walletCnt;
  const netTag = client.rpcUrl.includes('devnet') ? 'devnet' : (client.rpcUrl.includes('octra.network') ? 'mainnet' : 'custom');

  console.log('');
  console.log(`${C.bold}=== octra cli (${netTag}) ===${C.reset}`);
  console.log(`workspace : ${C.bold}${st.info?.name || 'octra workspace'}${C.reset} ${C.dim}(${st.info?.description || ''})${C.reset}`);
  console.log(`circle    : ${st.circle_id}  ${C.dim}v=${st.meta.version}  key_epoch=${st.meta.key_epoch}  kv=${st.meta.kv_entries} entries / ${st.meta.kv_bytes} b${C.reset}`);
  console.log(`identity  : ${C.bold}${st.handle || 'member'}${C.reset} ${C.dim}(${st.address})${C.reset}  balance: ${st.balance ?? '?'} oct`);
  console.log(`session   : ${sess ? `${C.green}daemon unlocked (${sess.ttl_remaining_sec}s ttl)${C.reset}` : `${C.yellow}in-memory shell session${C.reset}`}`);
  console.log(`agents    : ${renderSubsBar(subs)}`);
  console.log(`vault     : ${C.bold}${ctxList.contexts.length}${C.reset} memory  |  ${C.bold}${openCnt}${C.reset} open handoffs (${claimedCnt} claimed)  |  ${C.bold}${secretCnt}${C.reset} secrets  |  ${C.bold}${walletCnt + 1}${C.reset} wallets`);
  console.log(`${C.dim}type "help" for commands, "do send 2 oct to ..." for intents, or "run claude|codex|kimi|antigravity".${C.reset}`);
  console.log('');
}

function printShellHelp() {
  console.log(`
${C.bold}Octra Terminal Commands:${C.reset}
  do <intent...>                                      Natural-language intent ("send 2 oct to ...", "check balances", "handoff to codex: ...")
  dashboard | status                                  Refresh workspace overview
  subs | connect [agent|all] | disconnect [agent|all] Manage claude, codex, kimi & agy integrations
  ctx ls | ctx show <slot> | ctx put <slot> --body "..." [--title "..."] [--pin] | ctx rm <slot>
  handoff ls | show <hid> | new --to <agent> --title "..." [--summary "..."] [--ctx <slot>]
  handoff claim <hid> | note <hid> <msg...> | done <hid> [summary...] | release <hid>
  secret ls | secret set <name> [--policy owner-only|env-only|agent-readable] | secret get <name> | secret rm <name>
  wallet ls | wallet new <name> --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet>
  wallet import <name> --chain <chain> [--key "..."] | wallet add <name> --chain <chain> --address <addr>
  wallet balance <octra|name> | wallet tokens <name> [--tokens 0x...,] | wallet proposals | wallet approve|reject <id>
  chain call --chain <chain> --method <rpc_method> [--params '[...]'] [--wallet <name>]
  run <claude|codex|kimi|agy> [--handoff <hid>] [--ctx <slot>] [--claim] [--print] [prompt...]
  members | passwd | rotate-key [revoke_addr] | withdraw <oct_addr> --amount <oct> | clear | help | exit
`);
}

async function execShellCommand(line, { client, cloudCliPath, askSecret }) {
  const tokens = splitShellArgs(line);
  if (!tokens.length) return '';
  const cmd = tokens[0].toLowerCase();
  const rest = tokens.slice(1);
  const { opts, pos } = parseMiniFlags(rest);

  if (cmd === 'do' || cmd === 'intent') {
    const text = rest.join(' ').trim();
    if (!text) throw new Error('usage: do <natural-language intent>');
    const sess = await pingSession();
    if (sess) {
      const res = await sessionCall('intent_run', { intent: text, agent: client.handle || 'shell' });
      if (res.requires_approval && res.result?.proposal_id) {
        return `queued approval #${res.result.proposal_id}: ${res.result.wallet} (${res.result.chain}) -> ${res.result.to || 'sign'}. Approve in Approvals tab or "wallet approve ${res.result.proposal_id}".`;
      }
      return JSON.stringify(res.result, null, 2);
    }
    const res = await executeIntent(client, text, { agent: client.handle || 'shell' });
    if (res.requires_approval) {
      return `requires approval (enter directly in the Octra prompt or run "octra do ..." to confirm and broadcast)`;
    }
    return JSON.stringify(res.result, null, 2);
  }
  if (cmd === 'subs') {
    const subs = inspectAllAgents();
    return subs.map((s) => `${s.id}: ${s.authenticated ? (s.wired ? 'READY' : 'AUTH_ONLY') : 'OFFLINE'} (${s.detail})`).join('\n');
  }
  if (cmd === 'connect') {
    const targets = (!pos[0] || pos[0] === 'all') ? AGENT_IDS : [pos[0]];
    const lines = [];
    for (const id of targets) {
      const res = await connectAgent(id, { forceLogin: Boolean(opts.login), cloudCliPath });
      lines.push(res.ok ? `✓ ${id}: ${res.wired.detail}` : `✗ ${id}: ${res.error}`);
    }
    return lines.join('\n');
  }
  if (cmd === 'disconnect') {
    const targets = (!pos[0] || pos[0] === 'all') ? AGENT_IDS : [pos[0]];
    for (const id of targets) unwireAgentIntegration(id);
    return `disconnected ${targets.join(', ')}`;
  }
  if (cmd === 'ctx') {
    const sub = pos[0] || 'ls';
    if (sub === 'ls' || sub === 'list') {
      const res = await client.listContexts({ includeArchived: Boolean(opts.all) });
      if (!res.contexts.length) return '(no contexts)';
      return res.contexts.map((c) => c.locked
        ? `#${c.cid} [LOCKED] ${c.error}`
        : `${c.pinned ? '★' : ' '} #${c.cid} ${c.slot} (rev ${c.rev}, by ${c.agent || c.last_editor}): ${c.title}`).join('\n');
    }
    if (sub === 'show' || sub === 'get') {
      const c = await client.getContext(pos[1]);
      if (!c) return `context "${pos[1]}" not found`;
      return `[${c.slot}] ${c.title} (cid=${c.cid}, rev=${c.rev})\n${c.body}`;
    }
    if (sub === 'put' || sub === 'set') {
      const slot = pos[1];
      if (!slot) throw new Error('usage: ctx put <slot> --body "..." [--title "..."] [--pin]');
      const body = opts.body ?? pos.slice(2).join(' ');
      const res = await client.putContext({
        slot,
        title: opts.title || slot,
        body,
        summary: opts.summary || '',
        tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()) : [],
        agent: client.handle || 'shell',
        pin: Boolean(opts.pin)
      });
      return `saved ${res.slot} (cid=${res.cid}, rev=${res.rev}, tx=${res.tx_hash?.slice(0, 12)})`;
    }
    if (sub === 'rm' || sub === 'archive') {
      const cur = await client.getContext(pos[1]);
      if (!cur) throw new Error(`context "${pos[1]}" not found`);
      await client.putContext({ slot: cur.slot, title: cur.title, body: cur.body, expectedRev: cur.rev, archive: true, agent: client.handle || 'shell' });
      return `archived ${cur.slot}`;
    }
    throw new Error(`unknown ctx subcommand: ${sub}`);
  }
  if (cmd === 'handoff' || cmd === 'hf') {
    const sub = pos[0] || 'ls';
    if (sub === 'ls' || sub === 'list') {
      const res = await client.listHandoffs({ status: pos[1] || 'all', toAgent: opts.to || '', limit: 30 });
      if (!res.handoffs.length) return '(no handoffs)';
      return res.handoffs.map((h) => `#${h.hid} [${h.status}] ${h.from_agent || '?'}->${h.to_agent} ${h.title}`).join('\n');
    }
    if (sub === 'show' || sub === 'get') {
      const h = await client.getHandoff(Number(pos[1]), true);
      if (!h) return `handoff #${pos[1]} not found`;
      return `#${h.hid} ${h.title} [${h.status}] ${h.from_agent}->${h.to_agent}\n${h.summary || h.body || ''}`;
    }
    if (sub === 'new' || sub === 'create') {
      const title = opts.title || pos.slice(1).join(' ');
      if (!title) throw new Error('usage: handoff new --to <agent> --title "..."');
      const res = await client.createHandoff({
        fromAgent: opts.from || client.handle || 'shell',
        toAgent: opts.to || 'any',
        title,
        summary: opts.summary || '',
        body: opts.body || '',
        ctxSlot: opts.ctx || '',
        priority: opts.priority || 'normal'
      });
      return `created handoff #${res.hid} (tx=${res.tx_hash?.slice(0, 12)})`;
    }
    if (sub === 'claim') {
      const hid = Number(pos[1]);
      const res = await client.claimHandoff(hid, { lease: Number(opts.lease || 300), agent: opts.agent || client.handle || 'shell', note: opts.note || '' });
      return `claimed handoff #${hid} until epoch ${res.lease_until}`;
    }
    if (sub === 'note') {
      const hid = Number(pos[1]);
      const body = opts.body || pos.slice(2).join(' ');
      const res = await client.addHandoffNote(hid, { agent: opts.agent || client.handle || 'shell', body });
      return `added note #${res.seq} to handoff #${hid}`;
    }
    if (sub === 'done' || sub === 'release' || sub === 'cancel') {
      const hid = Number(pos[1]);
      const stName = sub === 'cancel' ? 'cancelled' : sub;
      const summary = opts.summary || pos.slice(2).join(' ');
      await client.updateHandoffStatus(hid, stName, { agent: opts.agent || client.handle || 'shell', summary, body: opts.body || '' });
      return `handoff #${hid} -> ${stName}`;
    }
    throw new Error(`unknown handoff subcommand: ${sub}`);
  }
  if (cmd === 'secret' || cmd === 'sec') {
    const sub = pos[0] || 'ls';
    if (sub === 'ls' || sub === 'list') {
      const res = await client.listSecrets({ kind: opts.kind || 'all', includeArchived: Boolean(opts.all) });
      if (!res.secrets.length) return '(no secrets)';
      return res.secrets.map((s) => `#${s.sid} [${s.kind}:${s.policy}] ${s.name}${s.address ? ` (${s.chain}:${shortAddr(s.address)})` : ''}`).join('\n');
    }
    if (sub === 'set') {
      const name = pos[1];
      if (!name) throw new Error('usage: secret set <name> [--policy owner-only|env-only|agent-readable] [--value "..."]');
      const value = opts.value !== undefined ? String(opts.value) : await askSecret(`Secret value for "${name}": `);
      const res = await client.putSecret({
        name,
        kind: opts.kind || 'secret',
        policy: opts.policy || 'owner-only',
        value,
        description: opts.desc || '',
        tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()) : []
      });
      return `stored secret "${res.name}" (sid=${res.sid}, policy=${res.policy})`;
    }
    if (sub === 'get' || sub === 'show') {
      const s = await client.getSecret(pos[1], { callerRole: 'owner' });
      if (!s) return `secret "${pos[1]}" not found`;
      return `${s.name} [${s.kind}/${s.policy}] = ${s.value || '(empty)'}`;
    }
    if (sub === 'rm' || sub === 'archive') {
      const cur = await client.getSecret(pos[1], { callerRole: 'owner' });
      if (!cur) throw new Error(`secret "${pos[1]}" not found`);
      await client.putSecret({ name: cur.name, kind: cur.kind, policy: cur.policy, value: '', chain: cur.chain, address: cur.address, rpcUrl: cur.rpc_url, archive: true, expectedRev: cur.rev });
      return `archived secret "${cur.name}"`;
    }
    throw new Error(`unknown secret subcommand: ${sub}`);
  }
  if (cmd === 'wallet') {
    const sub = pos[0] || 'ls';
    if (sub === 'ls' || sub === 'list') {
      const res = await client.listWallets();
      const rows = [];
      if (res.primary_wallet) rows.push(`* [PRIMARY:${res.primary_wallet.chain}] octra ${res.primary_wallet.address}`);
      for (const w of res.wallets) rows.push(`#${w.sid} [${w.chain}${w.has_signer === false ? ':WATCH' : ':SIGNER'}] ${w.name} ${w.address}`);
      return rows.length ? rows.join('\n') : '(no wallets)';
    }
    if (sub === 'new') {
      const name = pos[1];
      const chain = opts.chain || 'base';
      if (!name) throw new Error('usage: wallet new <name> --chain <chain>');
      const res = await client.createWallet({ name, chain, description: opts.desc || '', rpcUrl: opts.rpc || '', overwrite: Boolean(opts.force) });
      return `created ${res.chain} wallet "${res.name}": ${res.address}`;
    }
    if (sub === 'import') {
      const name = pos[1];
      if (!name || !opts.chain) throw new Error('usage: wallet import <name> --chain <chain> [--key "..."]');
      const secretInput = opts.key !== undefined ? String(opts.key) : await askSecret(`Private key for ${opts.chain} wallet "${name}": `);
      const res = await client.importWallet({ name, chain: opts.chain, secretInput, description: opts.desc || '', rpcUrl: opts.rpc || '', overwrite: Boolean(opts.force) });
      return `imported ${res.chain} wallet "${res.name}": ${res.address}`;
    }
    if (sub === 'add') {
      const name = pos[1];
      if (!name || !opts.chain || !opts.address) throw new Error('usage: wallet add <name> --chain <chain> --address <addr>');
      const res = await client.addWatchWallet({ name, chain: opts.chain, address: opts.address, description: opts.desc || '', rpcUrl: opts.rpc || '', overwrite: Boolean(opts.force) });
      return `added watch wallet "${res.name}" (${res.chain}): ${res.address}`;
    }
    if (sub === 'balance' || sub === 'bal') {
      const b = await client.getWalletBalance(pos[1] || 'octra');
      return `${b.name} (${b.chain}): ${b.balance} ${b.unit} (${b.address})`;
    }
    if (sub === 'tokens') {
      const tokens = opts.tokens ? String(opts.tokens).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const tRes = await client.getWalletTokens(pos[1], tokens);
      if (!tRes.tokens.length) return `${tRes.name} (${tRes.chain}): no tokens found`;
      return tRes.tokens.map((t) => `${t.symbol || shortAddr(t.mint || t.contract)}: ${t.amount}`).join('\n');
    }
    if (sub === 'proposals' || sub === 'approvals') {
      const res = await sessionCall('wallet_proposals', { status: opts.status || 'all' });
      if (!res.proposals.length) return '(no proposals)';
      return res.proposals.map((p) => `#${p.id} [${p.status}] ${p.kind} ${p.wallet} (${p.chain}) by ${p.agent}`).join('\n');
    }
    if (sub === 'approve') {
      const res = await sessionCall('wallet_approve', { id: Number(pos[1]) });
      return `approved #${res.proposal.id}: ${res.proposal.result?.tx_hash || res.proposal.result?.signature || res.proposal.result?.signature_b58 || 'ok'}`;
    }
    if (sub === 'reject') {
      const res = await sessionCall('wallet_reject', { id: Number(pos[1]), reason: opts.reason || 'rejected by owner' });
      return `rejected proposal #${res.proposal.id}`;
    }
    throw new Error(`unknown wallet subcommand: ${sub}`);
  }
  if (cmd === 'chain') {
    if (pos[0] !== 'call') throw new Error('usage: chain call --chain <id> --method <rpc_method> [--params \'[...]\']');
    const method = opts.method || pos[1];
    const params = opts.params ? JSON.parse(opts.params) : [];
    const res = await client.callChain({ chain: opts.chain || '', wallet: opts.wallet || '', rpcUrl: opts.rpc || '', method, params });
    return JSON.stringify(res.result, null, 2);
  }
  if (cmd === 'withdraw') {
    const to = pos[0];
    const amt = opts.amount || pos[1];
    if (!to || !amt) throw new Error('usage: withdraw <oct_addr> --amount <oct>');
    const res = await client.withdrawOct(to, amt);
    return `withdrew ${amt} OCT -> ${to} (tx=${res.tx_hash?.slice(0, 12)})`;
  }
  if (cmd === 'members') {
    const res = await client.listAllMembers();
    return res.members.map((m) => `${m.allowed ? 'ALLOW' : 'REVOK'} role=${m.role} ${m.addr}`).join('\n');
  }
  if (cmd === 'passwd') {
    const p1 = await askSecret('New workspace password (12+ chars): ');
    const p2 = await askSecret('Confirm new password: ');
    if (p1 !== p2) throw new Error('passwords do not match');
    const res = await client.changePassword(p1);
    return `password rotated (${res.rewrapped_epochs} epochs re-wrapped)`;
  }
  if (cmd === 'rotate-key') {
    const res = await client.rotateKeyEpoch({ revokeAddr: pos[0] || '' });
    return `rotated to key_epoch=${res.key_epoch}`;
  }
  throw new Error(`unknown command "${cmd}"`);
}

async function runClassicRepl({ client, cloudCliPath }) {
  await renderDashboard(client);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${C.bold}octra${C.reset}${C.dim}(ep${client.keyEpoch})${C.reset}> `
  });
  let closed = false;
  rl.on('close', () => { closed = true; });
  const safePrompt = () => {
    if (!closed) {
      rl.setPrompt(`${C.bold}octra${C.reset}${C.dim}(ep${client.keyEpoch})${C.reset}> `);
      rl.prompt();
    }
  };
  const askSecret = async (label) => {
    rl.pause();
    try { return await promptPassword(label); }
    finally { rl.resume(); }
  };

  safePrompt();
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) { safePrompt(); continue; }
    const tokens = splitShellArgs(line);
    const cmd = tokens[0].toLowerCase();
    const { opts, pos } = parseMiniFlags(tokens.slice(1));
    try {
      if (cmd === 'exit' || cmd === 'quit' || cmd === 'q') break;
      if (cmd === 'clear') { process.stdout.write('\x1b[2J\x1b[H'); await renderDashboard(client); }
      else if (cmd === 'help' || cmd === '?') printShellHelp();
      else if (cmd === 'dashboard' || cmd === 'status') await renderDashboard(client);
      else if (cmd === 'run') {
        const agentId = pos[0];
        if (!AGENT_IDS.includes(agentId)) { console.log(`  usage: run <${AGENT_IDS.join('|')}> [options]`); safePrompt(); continue; }
        rl.pause();
        const res = await launchAgent(agentId, {
          client,
          handoffId: opts.handoff ? Number(opts.handoff) : null,
          ctxSlots: opts.ctx ? String(opts.ctx).split(',').map((s) => s.trim()).filter(Boolean) : [],
          prompt: opts.prompt || pos.slice(1).join(' '),
          printMode: Boolean(opts.print),
          claim: Boolean(opts.claim),
          cloudCliPath
        });
        if (opts.print && res.stdout) console.log(res.stdout);
        if (opts.print && res.stderr) console.error(res.stderr);
        rl.resume();
      } else {
        const out = await execShellCommand(line, { client, cloudCliPath, askSecret });
        if (out) console.log(out);
      }
    } catch (err) {
      console.log(`  ${C.red}error:${C.reset} ${err.message || err}`);
    }
    safePrompt();
  }
  rl.close();
}

function splitKeyEvents(str) {
  const out = [];
  let i = 0;
  while (i < str.length) {
    if (str[i] === '\x1b') {
      if (str[i + 1] === '[') {
        let j = i + 2;
        while (j < str.length && !/[A-Za-z~]/.test(str[j])) j++;
        if (j < str.length) {
          out.push(str.slice(i, j + 1));
          i = j + 1;
          continue;
        }
      }
      out.push('\x1b');
      i += 1;
      continue;
    }
    out.push(str[i]);
    i += 1;
  }
  return out;
}

async function runFullScreenTui({ client, cloudCliPath }) {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const TABS = ['prompt', 'memory', 'handoffs', 'vault', 'approvals', 'agents'];

  const app = {
    tab: 0,
    cursor: [0, 0, 0, 0, 0, 0],
    scroll: 0,
    input: '',
    inputPos: 0,
    history: [],
    histIdx: -1,
    slashIdx: 0,
    feed: [],
    feedScroll: 0,
    activeAgent: '',
    status: null,
    contexts: [],
    handoffs: [],
    handoffCache: new Map(),
    rawCtxCache: new Map(),
    showRawCipher: false,
    primaryWallet: typeof client.primaryOctraWalletMeta === 'function' ? client.primaryOctraWalletMeta() : null,
    wallets: [],
    secrets: [],
    balances: new Map(),
    tokens: new Map(),
    revealedSecret: null,
    proposals: [],
    subs: [],
    sess: null,
    toast: '',
    busy: false,
    busyLabel: '',
    spinIdx: 0,
    inModal: false,
    exiting: false
  };

  const pickDefaultAgent = () => {
    if (app.activeAgent && app.subs.some((s) => s.id === app.activeAgent && s.authenticated)) return;
    const ready = app.subs.find((s) => s.authenticated && s.wired) || app.subs.find((s) => s.authenticated);
    app.activeAgent = ready ? ready.id : '';
  };

  const pushFeed = (kind, text) => {
    app.feed.push({ kind, text: String(text ?? '') });
    if (app.feed.length > 200) app.feed.splice(0, app.feed.length - 200);
    app.feedScroll = 0;
  };

  const enterAltScreen = () => {
    stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
    if (stdin.isTTY) {
      stdin.setRawMode(true);
      stdin.resume();
    }
  };

  const leaveAltScreen = () => {
    if (stdin.isTTY) {
      try { stdin.setRawMode(false); } catch {}
    }
    stdin.pause();
    stdout.write('\x1b[?25h\x1b[?1049l');
  };

  const setToast = (text, kind = 'info') => {
    const icon = kind === 'ok' ? `${C.green}✓${C.reset}` : (kind === 'err' ? `${C.red}✗${C.reset}` : (kind === 'warn' ? `${C.yellow}!${C.reset}` : `${C.bold}◆${C.reset}`));
    app.toast = `${icon} ${text}`;
  };

  const getSlashMatches = () => {
    if (app.tab !== 0 || !app.input.startsWith('/') || app.input.includes(' ')) return [];
    const q = app.input.toLowerCase();
    return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q)).slice(0, 6);
  };

  const memoryItems = () => [
    { itemKind: 'action', actionId: 'new_ctx', label: '+ new memory note' },
    ...app.contexts.map((c) => ({ itemKind: 'context', data: c }))
  ];

  const handoffItems = () => [
    { itemKind: 'action', actionId: 'new_hf', label: '+ new cross-agent handoff' },
    ...app.handoffs.map((h) => ({ itemKind: 'handoff', data: h }))
  ];

  const vaultItems = () => {
    const primary = app.primaryWallet || (typeof client.primaryOctraWalletMeta === 'function' ? client.primaryOctraWalletMeta() : null);
    return [
      { itemKind: 'action', actionId: 'import_wal', label: '+ import eth / solana / octra key' },
      { itemKind: 'action', actionId: 'gen_wal', label: '+ generate new wallet' },
      { itemKind: 'action', actionId: 'watch_wal', label: '+ add watch-only address' },
      { itemKind: 'action', actionId: 'new_sec', label: '+ store new secret' },
      ...(primary ? [{ itemKind: 'wallet', data: primary }] : []),
      ...app.wallets.map((w) => ({ itemKind: 'wallet', data: w })),
      ...app.secrets.map((s) => ({ itemKind: 'secret', data: s }))
    ];
  };

  const listLengthForTab = (t) => {
    if (t === 1) return memoryItems().length;
    if (t === 2) return handoffItems().length;
    if (t === 3) return vaultItems().length;
    if (t === 4) return app.proposals.length;
    if (t === 5) return AGENT_IDS.length;
    return 0;
  };

  const clampCursors = () => {
    for (let t = 1; t <= 5; t++) {
      const len = listLengthForTab(t);
      if (len === 0) app.cursor[t] = 0;
      else if (app.cursor[t] >= len) app.cursor[t] = len - 1;
      else if (app.cursor[t] < 0) app.cursor[t] = 0;
    }
  };

  const refreshData = async (silent = false, refreshSubs = false) => {
    if (!silent) { setToast('syncing encrypted circle state...', 'info'); draw(); }
    try {
      const [st, ctxRes, hfRes, secRes, walRes, sess] = await Promise.all([
        client.getStatus(),
        client.listContexts({ page: 1, limit: 100, includeArchived: false }),
        client.listHandoffs({ status: 'all', limit: 100 }),
        client.listSecrets({ page: 1, limit: 100, includeArchived: false }).catch(() => ({ secrets: [] })),
        client.listWallets().catch(() => ({ wallets: [] })),
        pingSession()
      ]);
      app.status = st;
      app.contexts = ctxRes.contexts || [];
      app.handoffs = hfRes.handoffs || [];
      app.primaryWallet = walRes.primary_wallet || (typeof client.primaryOctraWalletMeta === 'function' ? client.primaryOctraWalletMeta() : null);
      app.wallets = walRes.wallets || [];
      app.secrets = (secRes.secrets || []).filter((s) => s.kind !== 'wallet');
      if (refreshSubs || !app.subs.length) app.subs = inspectAllAgents();
      pickDefaultAgent();
      app.sess = sess;
      if (sess) {
        try {
          const pRes = await sessionCall('wallet_proposals', { status: 'all' });
          app.proposals = pRes.proposals || [];
        } catch {
          app.proposals = [];
        }
      } else {
        app.proposals = [];
      }
      clampCursors();
      await loadSelectedDetails();
      if (!silent) setToast(`synced epoch ${st.meta?.epoch ?? '?'} (${st.balance ?? '?'} oct)`, 'ok');
    } catch (err) {
      if (!silent) setToast(err.message || String(err), 'err');
    }
    draw();
  };

  const pollSessionOnly = async () => {
    if (app.inModal || app.busy || app.exiting) return;
    try {
      const prevPending = app.proposals.filter((p) => p.status === 'pending').length;
      const sess = await pingSession();
      app.sess = sess;
      if (sess) {
        const pRes = await sessionCall('wallet_proposals', { status: 'all' });
        app.proposals = pRes.proposals || [];
      }
      const nextPending = app.proposals.filter((p) => p.status === 'pending').length;
      if (nextPending > prevPending) {
        const latest = app.proposals.find((p) => p.status === 'pending');
        const note = `Pending approval #${latest?.id} from ${latest?.agent} (${latest?.wallet} on ${latest?.chain}). Type "approve ${latest?.id}" or "/approvals".`;
        pushFeed('warn', note);
        setToast(note, 'warn');
      }
      if (nextPending !== prevPending || app.tab === 4) {
        clampCursors();
        draw();
      }
    } catch {}
  };

  const loadSelectedDetails = async () => {
    if (app.tab === 1) {
      const it = memoryItems()[app.cursor[1]];
      if (it?.itemKind === 'context' && app.showRawCipher && !app.rawCtxCache.has(it.data.cid)) {
        try {
          const raw = await client.getRawContext(it.data.cid);
          if (raw) app.rawCtxCache.set(it.data.cid, raw);
        } catch {}
      }
    }
    if (app.tab === 2) {
      const it = handoffItems()[app.cursor[2]];
      if (it?.itemKind === 'handoff' && !app.handoffCache.has(it.data.hid)) {
        try {
          const full = await client.getHandoff(it.data.hid, true);
          if (full) app.handoffCache.set(it.data.hid, full);
        } catch {}
      }
    }
  };

  const buildSplit = (leftLines, rightLines, width, height) => {
    const leftW = Math.max(26, Math.min(42, Math.floor(width * 0.36)));
    const rightW = Math.max(20, width - leftW - 5);
    const out = [];
    for (let r = 0; r < height; r++) {
      const l = fitLine(leftLines[r] ?? '', leftW);
      const ri = fitLine(rightLines[r] ?? '', rightW);
      out.push(` ${padRight(l, leftW)} ${C.dim}│${C.reset} ${ri}`);
    }
    return out;
  };

  const renderPromptView = (W, availH) => {
    const innerW = Math.max(30, W - 4);
    const slashMatches = getSlashMatches();
    const slashH = slashMatches.length ? slashMatches.length + 1 : 0;
    const promptH = 4;
    const feedH = Math.max(4, availH - slashH - promptH);

    const renderedFeed = [];
    if (!app.feed.length) {
      const st = app.status;
      const addr = app.primaryWallet?.address || st?.address || client.signer?.address || '';
      const openCnt = app.handoffs.filter((h) => h.status === 'open' || (h.status === 'claimed' && h.lease_expired)).length;
      const pendingCnt = app.proposals.filter((p) => p.status === 'pending').length;
      const readyAgents = app.subs.filter((s) => s.authenticated).map((s) => (s.id === app.activeAgent ? `${C.bold}${agentDisplayName(s.id)}*${C.reset}` : agentDisplayName(s.id)));
      const netName = client.rpcUrl.includes('devnet') ? 'devnet' : (client.rpcUrl.includes('octra.network') ? 'mainnet' : 'custom');
      const hero = [
        `      ${C.dim}╭───────╮${C.reset}`,
        `     ${C.dim}╱  ╭───╮  ╲${C.reset}     ${C.bold}octra cli${C.reset}  ${C.dim}${clipStr(st?.info?.name || 'workspace', 24)} · ${netName} · ep${st?.meta?.key_epoch ?? client.keyEpoch}${C.reset}`,
        `    ${C.dim}│  │${C.reset}  ${C.bold}●${C.reset}  ${C.dim}│  │${C.reset}    ${C.dim}wallet${C.reset} ${C.bold}${shortAddr(addr, 14, 8)}${C.reset}  ${C.green}${st?.balance ?? '?'} oct${C.reset}`,
        `     ${C.dim}╲  ╰───╯  ╱${C.reset}     ${C.dim}circle ${shortAddr(st?.circle_id || client.circleId, 14, 8)}${C.reset}`,
        `      ${C.dim}╰───────╯${C.reset}`,
        '',
        `    ${C.dim}memory:${C.reset} ${app.contexts.length}   ${C.dim}handoffs:${C.reset} ${openCnt}   ${C.dim}wallets:${C.reset} ${app.wallets.length + (app.primaryWallet ? 1 : 0)}   ${C.dim}secrets:${C.reset} ${app.secrets.length}${pendingCnt ? `   ${C.yellow}approvals: ${pendingCnt}${C.reset}` : ''}`,
        `    ${C.dim}agents:${C.reset} ${readyAgents.length ? readyAgents.join(` ${C.dim}·${C.reset} `) : `${C.dim}none signed in (type /agents)${C.reset}`}`,
        '',
        `    ${C.dim}try typing:${C.reset}`,
        `      ${C.bold}send 2 oct to <address|handle>${C.reset}   ${C.dim}·${C.reset}   ${C.bold}check balances${C.reset}   ${C.dim}·${C.reset}   ${C.bold}my address${C.reset}`,
        `      ${C.bold}handoff to codex: <task>${C.reset}         ${C.dim}·${C.reset}   ${C.bold}remember projects/app: <note>${C.reset}`,
        `      ${C.dim}or ask ${app.activeAgent ? agentDisplayName(app.activeAgent) : 'an ai agent'} anything   ·   type / for commands${C.reset}`
      ];
      const topPad = Math.max(0, Math.floor((feedH - hero.length) / 2));
      for (let i = 0; i < topPad; i++) renderedFeed.push('');
      for (const ln of hero) renderedFeed.push(ln);
    } else {
      for (const entry of app.feed) {
        if (entry.kind === 'user') {
          const lines = wrapText(entry.text, innerW - 2);
          lines.forEach((ln, idx) => {
            renderedFeed.push(idx === 0 ? `  ${C.bold}❯ ${ln}${C.reset}` : `    ${C.bold}${ln}${C.reset}`);
          });
        } else if (entry.kind === 'err') {
          for (const ln of wrapText(entry.text, innerW - 4)) renderedFeed.push(`    ${C.red}✗ ${ln}${C.reset}`);
        } else if (entry.kind === 'warn') {
          for (const ln of wrapText(entry.text, innerW - 4)) renderedFeed.push(`    ${C.yellow}! ${ln}${C.reset}`);
        } else if (entry.kind === 'ok') {
          for (const ln of wrapText(entry.text, innerW - 4)) renderedFeed.push(`    ${C.green}✓ ${ln}${C.reset}`);
        } else if (entry.kind === 'agent') {
          for (const ln of wrapText(entry.text, innerW - 2)) renderedFeed.push(`  ${ln}`);
        } else {
          for (const ln of wrapText(entry.text, innerW - 2)) renderedFeed.push(`  ${C.dim}${ln}${C.reset}`);
        }
        renderedFeed.push('');
      }
    }

    const maxScroll = Math.max(0, renderedFeed.length - feedH);
    if (app.feedScroll > maxScroll) app.feedScroll = maxScroll;
    const endIdx = Math.max(0, renderedFeed.length - app.feedScroll);
    const startIdx = Math.max(0, endIdx - feedH);
    const visibleFeed = renderedFeed.slice(startIdx, endIdx).map((l) => fitLine(l, W));
    while (visibleFeed.length < feedH) visibleFeed.push('');

    const slashLines = [];
    if (slashMatches.length) {
      if (app.slashIdx >= slashMatches.length) app.slashIdx = 0;
      slashLines.push(` ${C.dim}${'─'.repeat(Math.max(10, W - 2))}${C.reset}`);
      for (let i = 0; i < slashMatches.length; i++) {
        const it = slashMatches[i];
        const sel = i === app.slashIdx;
        const rowText = `${it.cmd.padEnd(13)} ${clipStr(it.desc, Math.max(10, W - 20))}`;
        if (sel) slashLines.push(`  ${C.inv}${C.bold} ▸ ${padRight(rowText, Math.max(10, W - 7))} ${C.reset}`);
        else slashLines.push(`    ${C.bold}${it.cmd.padEnd(13)}${C.reset} ${C.dim}${clipStr(it.desc, Math.max(10, W - 20))}${C.reset}`);
      }
    }

    const boxW = Math.max(20, W - 2);
    const boxInner = boxW - 4;
    const agentTag = app.activeAgent ? ` [${agentDisplayName(app.activeAgent)}]` : '';
    const promptPrefixPlain = `octra cli${agentTag} ❯ `;
    const promptPrefix = `${C.bold}octra cli${C.reset}${C.dim}${agentTag}${C.reset} ${C.bold}❯${C.reset} `;
    const availInputW = Math.max(10, boxInner - promptPrefixPlain.length);
    const chars = [...app.input];
    const pos = Math.max(0, Math.min(chars.length, app.inputPos));
    const winStart = pos >= availInputW ? pos - availInputW + 1 : 0;
    const visibleChars = chars.slice(winStart, winStart + availInputW);
    const relPos = pos - winStart;
    const before = visibleChars.slice(0, relPos).join('');
    const curCh = visibleChars[relPos] ?? ' ';
    const after = visibleChars.slice(relPos + 1).join('');
    let promptBody;
    if (!app.input && !app.busy) {
      const ph = clipStr('ask anything, "send 2 oct to ...", "check balances", or type / for commands', Math.max(6, availInputW - 1));
      promptBody = `${promptPrefix}${C.inv} ${C.reset}${C.dim}${ph}${C.reset}`;
    } else {
      promptBody = `${promptPrefix}${before}${C.inv}${curCh}${C.reset}${after}`;
    }
    const promptTop = ` ${C.dim}╭${'─'.repeat(boxW - 2)}╮${C.reset}`;
    const promptMid = ` ${C.dim}│${C.reset} ${padRight(fitLine(promptBody, boxInner), boxInner)} ${C.dim}│${C.reset}`;
    const promptBot = ` ${C.dim}╰${'─'.repeat(boxW - 2)}╯${C.reset}`;

    const spinCh = SPINNER_FRAMES[app.spinIdx % SPINNER_FRAMES.length];
    const footerLine = app.busy
      ? `  ${C.yellow}${spinCh} ${clipStr(app.busyLabel || 'working...', W - 5)}${C.reset}`
      : (app.toast
          ? `  ${fitLine(app.toast, W - 3)}`
          : `  ${C.bold}enter${C.reset}${C.dim} send  ${C.reset}${C.bold}tab${C.reset}${C.dim} views  ${C.reset}${C.bold}↑/↓${C.reset}${C.dim} history  ${C.reset}${C.bold}/${C.reset}${C.dim} commands  ${C.reset}${C.bold}pgup/pgdn${C.reset}${C.dim} scroll  ${C.reset}${C.bold}ctrl+c${C.reset}${C.dim} quit${C.reset}`);

    return [
      ...visibleFeed,
      ...slashLines,
      promptTop,
      promptMid,
      promptBot,
      fitLine(footerLine, W)
    ];
  };

  const renderMemory = (W, H) => {
    const leftW = Math.max(26, Math.min(42, Math.floor(W * 0.36)));
    const rightW = Math.max(20, W - leftW - 5);
    const items = memoryItems();
    const left = [`${C.bold}memory notes (${app.contexts.length})${C.reset}`, `${C.dim}${'─'.repeat(leftW)}${C.reset}`];
    const maxRows = H - 2;
    const start = Math.max(0, app.cursor[1] - maxRows + 2);
    for (let i = start; i < Math.min(items.length, start + maxRows); i++) {
      const it = items[i];
      const sel = i === app.cursor[1];
      if (it.itemKind === 'action') {
        const lbl = clipStr(it.label, leftW - 4);
        if (sel) left.push(`${C.inv}${C.bold} ▸ ${padRight(lbl, leftW - 4)} ${C.reset}`);
        else left.push(`   ${C.green}${padRight(lbl, leftW - 4)}${C.reset}`);
      } else {
        const c = it.data;
        const star = c.pinned ? '★' : ' ';
        const label = clipStr(`${star} ${c.slot || '#' + c.cid}`, leftW - 8);
        const rev = `r${c.rev}`;
        if (sel) left.push(`${C.inv}${C.bold} ▸ ${padRight(label, leftW - 8)} ${rev.padStart(3)} ${C.reset}`);
        else left.push(`   ${c.pinned ? C.yellow : ''}${padRight(label, leftW - 8)}${C.reset} ${C.dim}${rev.padStart(3)}${C.reset}`);
      }
    }

    const right = [];
    const sel = items[app.cursor[1]];
    if (!sel || sel.itemKind === 'action') {
      right.push(`${C.bold}create a new encrypted memory note${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      right.push('  press enter to open the guided form.');
      right.push('  every note is e2e3-encrypted with aes-256-gcm before leaving your laptop.');
      right.push('  slot names are hmac-blinded so project titles never leak onchain.');
    } else if (sel.data.locked) {
      right.push(`${C.red}locked record #${sel.data.cid}: ${sel.data.error}${C.reset}`);
    } else if (app.showRawCipher) {
      const cur = sel.data;
      const raw = app.rawCtxCache.get(cur.cid);
      right.push(`${C.yellow}${C.bold}onchain raw ciphertext${C.reset}  ${C.dim}(press enter -> plaintext)${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      right.push(`blinded slot_tag : ${cur.slot_tag}`);
      right.push(`cid / revision   : #${cur.cid} / rev ${cur.rev} (ep${cur.key_epoch})`);
      right.push(`plaintext sha256 : ${cur.sha256}`);
      right.push('');
      const payload = raw?.payload || '(loading raw ciphertext...)';
      for (const ln of wrapText(payload, rightW).slice(app.scroll, app.scroll + Math.max(4, H - 7))) {
        right.push(`${C.dim}${ln}${C.reset}`);
      }
    } else {
      const cur = sel.data;
      right.push(`${C.bold}${clipStr(cur.title || cur.slot, rightW)}${C.reset}`);
      right.push(`${cur.slot}  ${C.dim}rev=${cur.rev} ep=${cur.key_epoch} by=${cur.agent || shortAddr(cur.last_editor, 6, 4)}${C.reset}`);
      if (cur.tags?.length) right.push(`${C.dim}tags: ${cur.tags.join(', ')}${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      const bodyLines = wrapText(cur.body || '(empty)', rightW);
      const maxBody = Math.max(4, H - right.length - 1);
      for (const ln of bodyLines.slice(app.scroll, app.scroll + maxBody)) right.push(ln);
      if (bodyLines.length > app.scroll + maxBody) right.push(`${C.dim}↓ more (pgdn or ] to scroll)${C.reset}`);
      else right.push(`${C.green}press enter for actions (edit · pin · ciphertext view · archive)${C.reset}`);
    }
    return buildSplit(left, right, W, H);
  };

  const renderHandoffs = (W, H) => {
    const leftW = Math.max(26, Math.min(42, Math.floor(W * 0.36)));
    const rightW = Math.max(20, W - leftW - 5);
    const items = handoffItems();
    const left = [`${C.bold}handoffs (${app.handoffs.length})${C.reset}`, `${C.dim}${'─'.repeat(leftW)}${C.reset}`];
    const maxRows = H - 2;
    const start = Math.max(0, app.cursor[2] - maxRows + 2);
    for (let i = start; i < Math.min(items.length, start + maxRows); i++) {
      const it = items[i];
      const sel = i === app.cursor[2];
      if (it.itemKind === 'action') {
        const lbl = clipStr(it.label, leftW - 4);
        if (sel) left.push(`${C.inv}${C.bold} ▸ ${padRight(lbl, leftW - 4)} ${C.reset}`);
        else left.push(`   ${C.green}${padRight(lbl, leftW - 4)}${C.reset}`);
      } else {
        const h = it.data;
        const stTag = h.status === 'open' ? 'open' : (h.status === 'claimed' ? 'clmd' : (h.status === 'done' ? 'done' : 'canc'));
        const stCol = h.status === 'open' ? C.green : (h.status === 'claimed' ? C.yellow : C.dim);
        const title = clipStr(`#${h.hid} ${h.title}`, leftW - 10);
        if (sel) left.push(`${C.inv}${C.bold} ▸ ${padRight(title, leftW - 10)} ${stTag} ${C.reset}`);
        else left.push(`   ${padRight(title, leftW - 10)} ${stCol}${stTag}${C.reset}`);
      }
    }

    const right = [];
    const sel = items[app.cursor[2]];
    if (!sel || sel.itemKind === 'action') {
      right.push(`${C.bold}create a cross-agent handoff${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      right.push('  press enter to choose a target agent (claude code, codex, kimi, antigravity),');
      right.push('  priority, linked memory note, and task instructions.');
    } else {
      const cur = app.handoffCache.get(sel.data.hid) || sel.data;
      right.push(`${C.inv} ${cur.status} ${C.reset}  ${C.bold}#${cur.hid} ${clipStr(cur.title, rightW - 14)}${C.reset}`);
      right.push(`${C.dim}route: ${agentDisplayName(cur.from_agent || '?')} -> ${agentDisplayName(cur.to_agent)}  |  priority: ${cur.priority}  |  lease: ${cur.lease_until || 'none'}${cur.lease_expired ? ' (expired)' : ''}${C.reset}`);
      if (cur.ctx_slots?.length) right.push(`linked notes: ${cur.ctx_slots.join(', ')}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      const detail = [];
      if (cur.summary) { detail.push(`${C.bold}summary:${C.reset}`); detail.push(...wrapText(cur.summary, rightW)); detail.push(''); }
      if (cur.body) { detail.push(`${C.bold}details:${C.reset}`); detail.push(...wrapText(cur.body, rightW)); detail.push(''); }
      if (cur.result && !cur.result.locked) {
        detail.push(`${C.green}${C.bold}result (by ${agentDisplayName(cur.result.agent || '?')}):${C.reset}`);
        detail.push(...wrapText(cur.result.summary || cur.result.body || '(completed)', rightW));
        detail.push('');
      }
      const tl = cur.timeline || [];
      detail.push(`${C.bold}timeline (${tl.length} checkpoints):${C.reset}`);
      if (!tl.length) detail.push(`${C.dim}  (no checkpoints yet)${C.reset}`);
      for (const n of tl) {
        detail.push(`  ${C.dim}[#${n.seq} ${agentDisplayName(n.agent || shortAddr(n.author, 6, 4))} @ ep ${n.created}]${C.reset} ${clipStr(n.body, Math.max(10, rightW - 22))}`);
      }
      const maxD = Math.max(4, H - right.length - 1);
      for (const ln of detail.slice(app.scroll, app.scroll + maxD)) right.push(ln);
      right.push(`${C.green}press enter for actions (launch agent · claim · note · complete · release)${C.reset}`);
    }
    return buildSplit(left, right, W, H);
  };

  const renderVault = (W, H) => {
    const leftW = Math.max(26, Math.min(42, Math.floor(W * 0.36)));
    const rightW = Math.max(20, W - leftW - 5);
    const items = vaultItems();
    const totalWallets = app.wallets.length + (app.primaryWallet ? 1 : 0);
    const left = [`${C.bold}wallets (${totalWallets}) & secrets (${app.secrets.length})${C.reset}`, `${C.dim}${'─'.repeat(leftW)}${C.reset}`];
    const maxRows = H - 2;
    const start = Math.max(0, app.cursor[3] - maxRows + 2);
    for (let i = start; i < Math.min(items.length, start + maxRows); i++) {
      const it = items[i];
      const sel = i === app.cursor[3];
      if (it.itemKind === 'action') {
        const lbl = clipStr(it.label, leftW - 4);
        if (sel) left.push(`${C.inv}${C.bold} ▸ ${padRight(lbl, leftW - 4)} ${C.reset}`);
        else left.push(`   ${C.green}${padRight(lbl, leftW - 4)}${C.reset}`);
      } else if (it.itemKind === 'wallet') {
        const w = it.data;
        const label = w.is_primary
          ? clipStr(`★ octra (${w.chain})`, leftW - 4)
          : clipStr(`${w.has_signer === false ? '○' : '●'} ${w.chain} ${w.name}`, leftW - 4);
        if (sel) left.push(`${C.inv}${C.bold} ▸ ${padRight(label, leftW - 4)} ${C.reset}`);
        else left.push(`   ${w.is_primary ? C.yellow : ''}${padRight(label, leftW - 4)}${C.reset}`);
      } else {
        const s = it.data;
        const label = clipStr(`# ${s.name}`, leftW - 10);
        const pol = s.policy === 'agent-readable' ? 'agnt' : (s.policy === 'env-only' ? 'env ' : 'ownr');
        if (sel) left.push(`${C.inv}${C.bold} ▸ ${padRight(label, leftW - 10)} ${pol} ${C.reset}`);
        else left.push(`   ${padRight(label, leftW - 10)} ${C.dim}${pol}${C.reset}`);
      }
    }

    const right = [];
    const sel = items[app.cursor[3]];
    if (!sel || sel.itemKind === 'action') {
      right.push(`${C.bold}${sel?.label || 'encrypted vault'}${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      if (sel?.actionId === 'import_wal') {
        right.push('  press enter to choose ethereum, base, arbitrum, sepolia, solana, or octra');
        right.push('  and paste an existing private key (masked input).');
        right.push('  keys stay e2e3-encrypted under a separate hkdf subkey and never enter llms.');
      } else if (sel?.actionId === 'gen_wal') {
        right.push('  press enter to choose a chain and generate a brand-new keypair onchain.');
        right.push('  protected by create-only cas so existing wallet keys cannot be overwritten.');
      } else if (sel?.actionId === 'watch_wal') {
        right.push('  press enter to track any public eth, base, arbitrum, solana, btc, or octra');
        right.push('  address with live balance and token queries.');
      } else {
        right.push('  press enter to store an api key or credential with owner-only, env-only,');
        right.push('  or agent-readable policy.');
      }
    } else if (sel.itemKind === 'wallet') {
      const w = sel.data;
      const bal = app.balances.get(w.name);
      const toks = app.tokens.get(w.name);
      const signerBadge = w.is_primary
        ? `${C.yellow}★ primary octra wallet${C.reset}`
        : (w.has_signer === false ? `${C.dim}○ watch-only${C.reset}` : `${C.green}● signer${C.reset}`);
      right.push(`${C.bold}${w.name}${C.reset}  ${C.inv} ${w.chain} ${C.reset}  ${signerBadge}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      right.push(`address  : ${C.bold}${w.address}${C.reset}`);
      right.push(`rpc url  : ${C.dim}${clipStr(w.rpc_url, Math.max(12, rightW - 12))}${C.reset}`);
      right.push(`policy   : ${w.policy} (private key never exposed to agents)`);
      if (w.description) right.push(`note     : ${clipStr(w.description, Math.max(12, rightW - 12))}`);
      right.push('');
      if (bal) right.push(`balance  : ${C.green}${C.bold}${bal.balance} ${bal.unit.toLowerCase()}${C.reset} ${C.dim}(raw ${bal.balance_raw})${C.reset}`);
      else if (w.is_primary && app.status?.balance !== undefined) right.push(`balance  : ${C.green}${C.bold}${app.status.balance} oct${C.reset} ${C.dim}(press enter to refresh)${C.reset}`);
      else right.push(`balance  : ${C.dim}(press enter -> refresh balance)${C.reset}`);
      if (toks) {
        right.push('');
        right.push(`${C.bold}tokens (${toks.length}):${C.reset}`);
        if (!toks.length) right.push(`${C.dim}  (no non-zero token accounts found)${C.reset}`);
        for (const t of toks.slice(0, 6)) right.push(`  ${C.bold}${t.amount}${C.reset}  ${t.symbol || shortAddr(t.mint || t.contract, 10, 6)}`);
      }
      right.push('');
      if (w.chain.startsWith('octra')) {
        right.push(`${C.green}press enter for actions (balance · send oct · call circle · sign)${C.reset}`);
      } else {
        right.push(`${C.green}press enter for actions (balance · tokens · send/call · sign · archive)${C.reset}`);
      }
    } else {
      const s = sel.data;
      const revealed = app.revealedSecret && app.revealedSecret.name === s.name ? app.revealedSecret.value : null;
      right.push(`${C.bold}${s.name}${C.reset}  ${C.dim}[${s.kind} · ${s.policy}]${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      right.push(`sid / rev: #${s.sid} / rev ${s.rev}`);
      if (s.description) right.push(`note     : ${clipStr(s.description, Math.max(12, rightW - 12))}`);
      right.push('');
      if (revealed !== null) {
        right.push(`${C.yellow}value (ram only):${C.reset}`);
        for (const ln of wrapText(revealed, rightW - 2).slice(0, 8)) right.push(`  ${C.green}${ln}${C.reset}`);
      } else {
        right.push(`value    : ${C.dim}••••••••••••••••••••${C.reset}`);
      }
      right.push('');
      right.push(`${C.green}press enter for actions (reveal/hide · update · archive)${C.reset}`);
    }
    return buildSplit(left, right, W, H);
  };

  const renderApprovals = (W, H) => {
    const leftW = Math.max(26, Math.min(42, Math.floor(W * 0.36)));
    const rightW = Math.max(20, W - leftW - 5);
    const pendingCnt = app.proposals.filter((p) => p.status === 'pending').length;
    const left = [`${C.bold}approval queue (${pendingCnt} pending)${C.reset}`, `${C.dim}${'─'.repeat(leftW)}${C.reset}`];
    if (!app.proposals.length) {
      left.push(`${C.dim}  no requests yet.${C.reset}`);
      left.push(`${C.dim}  ask claude code, codex,${C.reset}`);
      left.push(`${C.dim}  kimi, or antigravity to${C.reset}`);
      left.push(`${C.dim}  prepare a tx or sign.${C.reset}`);
    } else {
      const maxRows = H - 2;
      const start = Math.max(0, app.cursor[4] - maxRows + 2);
      for (let i = start; i < Math.min(app.proposals.length, start + maxRows); i++) {
        const p = app.proposals[i];
        const sel = i === app.cursor[4];
        const tag = p.status === 'pending' ? 'pend' : (p.status === 'executed' ? 'exec' : (p.status === 'rejected' ? 'rej ' : 'fail'));
        const col = p.status === 'pending' ? C.yellow : (p.status === 'executed' ? C.green : C.red);
        const label = clipStr(`#${p.id} ${p.wallet} (${p.chain})`, leftW - 10);
        if (sel) left.push(`${C.inv}${C.bold} ▸ ${padRight(label, leftW - 10)} ${tag} ${C.reset}`);
        else left.push(`   ${padRight(label, leftW - 10)} ${col}${tag}${C.reset}`);
      }
    }

    const right = [];
    const p = app.proposals[app.cursor[4]];
    if (!p) {
      right.push(`${C.bold}how approval-gated intents & wallets work${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      right.push('  1. your built-in "octra" wallet works immediately; import eth / base /');
      right.push('     arbitrum / solana wallets in vault anytime.');
      right.push('  2. prompt claude code, codex, kimi, or antigravity: "send 2 oct to ...",');
      right.push('     "call circle", or "send 0.01 eth on base to 0x...".');
      right.push('  3. the agent simulates the tx and queues it right here.');
      right.push('  4. press enter to approve (signs in ram & broadcasts) or reject.');
    } else {
      const badge = `${C.inv}${C.bold} ${p.status} ${C.reset}`;
      right.push(`${badge}  ${C.bold}proposal #${p.id} (${p.kind})${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW)}${C.reset}`);
      right.push(`agent    : ${C.bold}${agentDisplayName(p.agent)}${C.reset}  ${C.dim}at ${p.created_at}${C.reset}`);
      if (p.reason) right.push(`reason   : ${clipStr(p.reason, Math.max(12, rightW - 12))}`);
      right.push(`wallet   : ${C.bold}${p.wallet}${C.reset} (${p.chain}) ${C.dim}${shortAddr(p.address, 10, 6)}${C.reset}`);
      if (p.kind === 'tx' && p.prepared) {
        const pr = p.prepared;
        if (pr.op === 'circle_call') {
          right.push(`circle   : ${pr.to}`);
          right.push(`method   : ${C.bold}${pr.method}${C.reset}  ${C.dim}${clipStr(JSON.stringify(pr.params || []), Math.max(10, rightW - 22))}${C.reset}`);
        } else {
          right.push(`to       : ${pr.to}`);
          if (pr.recipient_resolved) right.push(`resolved : ${C.dim}${clipStr(pr.recipient_resolved, Math.max(12, rightW - 12))}${C.reset}`);
          if (pr.amount) right.push(`amount   : ${C.bold}${pr.amount} ${pr.unit.toLowerCase()}${C.reset}`);
        }
        right.push(`est. fee : ${pr.estimated_fee}`);
        if (pr.data && pr.data !== '0x') right.push(`calldata : ${C.dim}${clipStr(pr.data, Math.max(12, rightW - 12))}${C.reset}`);
        if (pr.tx_b64) right.push(`solanatx : ${C.dim}${clipStr(pr.tx_b64, Math.max(12, rightW - 12))}${C.reset}`);
        const simBadge = pr.simulation_ok ? `${C.green}✓ simulation passed${C.reset}` : `${C.red}✗ simulation failed${C.reset}`;
        right.push(`dry-run  : ${simBadge} ${C.dim}${clipStr(pr.simulation_output, Math.max(10, rightW - 32))}${C.reset}`);
      } else if (p.kind === 'sign') {
        right.push('message  :');
        for (const ln of wrapText(p.message, rightW - 4).slice(0, 6)) right.push(`  ${C.yellow}${ln}${C.reset}`);
      }
      if (p.result) {
        right.push('');
        right.push(`${C.green}${C.bold}result:${C.reset} ${clipStr(p.result.tx_hash || p.result.signature || p.result.signature_b58 || JSON.stringify(p.result), Math.max(12, rightW - 10))}`);
      }
      if (p.error) {
        right.push('');
        right.push(`${C.red}error: ${clipStr(p.error, Math.max(12, rightW - 9))}${C.reset}`);
      }
      if (p.status === 'pending') {
        right.push('');
        right.push(`${C.green}press enter to approve or reject this request${C.reset}`);
      }
    }
    return buildSplit(left, right, W, H);
  };

  const renderAgents = (W, H) => {
    const leftW = Math.max(26, Math.min(42, Math.floor(W * 0.36)));
    const rightW = Math.max(20, W - leftW - 5);
    const left = [`${C.bold}agent subscriptions${C.reset}`, `${C.dim}${'─'.repeat(leftW)}${C.reset}`];
    for (let i = 0; i < AGENT_IDS.length; i++) {
      const id = AGENT_IDS[i];
      const s = app.subs.find((x) => x.id === id) || { id, installed: false, authenticated: false, wired: false, detail: '' };
      const sel = i === app.cursor[5];
      const dot = s.authenticated ? (s.wired ? '●' : '◐') : '○';
      const star = id === app.activeAgent ? '*' : ' ';
      const state = !s.installed ? 'miss' : (!s.authenticated ? 'auth' : (s.wired ? 'redy' : 'wire'));
      const col = s.authenticated && s.wired ? C.green : (s.authenticated ? C.yellow : C.red);
      const label = `${dot} ${agentDisplayName(id)}${star}`;
      if (sel) left.push(`${C.inv}${C.bold} ▸ ${padRight(label, leftW - 10)} ${state} ${C.reset}`);
      else left.push(`   ${col}${padRight(label, leftW - 10)}${C.reset} ${C.dim}${state}${C.reset}`);
    }

    const id = AGENT_IDS[app.cursor[5]];
    const s = app.subs.find((x) => x.id === id) || { id, installed: false, authenticated: false, wired: false, detail: '' };
    const right = [
      `${C.bold}${agentDisplayName(id)}${C.reset}  ${s.authenticated && s.wired ? `${C.green}● connected${C.reset}` : `${C.yellow}◐ needs setup${C.reset}`}${id === app.activeAgent ? `  ${C.inv} default prompt agent ${C.reset}` : ''}`,
      `${C.dim}${'─'.repeat(rightW)}${C.reset}`,
      `binary   : ${s.bin || '(not found in PATH)'}`,
      `account  : ${s.detail || 'not signed in'}`,
      `mode     : ${s.wire_mode || 'mcp'} (zero secrets in agent config)`,
      '',
      `${C.bold}21 live mcp tools exposed (server "octra"):${C.reset}`,
      `  intents  : cloud_intent ("send 2 oct to ...", handoffs, balances)`,
      `  memory   : status, list/get/put contexts`,
      `  handoffs : list/get/create/claim/note/complete`,
      `  vault    : list/get/set secrets (owner-only denied)`,
      `  chains   : primary octra + external wallets, balances, tokens, chain_call`,
      `  signing  : propose_tx, propose_sign, proposals (owner-approved)`,
      '',
      `${C.green}press enter for actions (set default · launch · launch on handoff · connect · disconnect)${C.reset}`
    ];
    return buildSplit(left, right, W, H);
  };

  const draw = () => {
    if (app.inModal || app.exiting) return;
    const W = Math.max(72, stdout.columns || 100);
    const H = Math.max(18, stdout.rows || 28);
    const st = app.status;
    const netLabel = client.rpcUrl.includes('devnet') ? 'devnet' : (client.rpcUrl.includes('octra.network') ? 'mainnet' : 'custom');
    const ttlStr = app.sess ? `${Math.ceil((app.sess.ttl_remaining_sec || 0) / 60)}m` : 'local';
    const subsCompact = app.subs.map((s) => `${s.authenticated && s.wired ? C.green + '●' : (s.authenticated ? C.yellow + '◐' : C.red + '○')}${C.reset}${agentDisplayName(s.id)}`).join(' ');

    const headerLeft = ` ${C.bold}◆ octra cli${C.reset} ${C.inv} ${netLabel} ${C.reset} ${C.bold}${clipStr(st?.info?.name || 'workspace', 16)}${C.reset} ${C.dim}${shortAddr(st?.circle_id || client.circleId, 8, 5)} ep${st?.meta?.key_epoch ?? client.keyEpoch}${C.reset}`;
    const headerRight = `${C.green}${st?.balance ?? '?'} oct${C.reset}  ${subsCompact}  ${C.dim}${ttlStr}${C.reset} `;
    const gap = Math.max(1, W - visLen(headerLeft) - visLen(headerRight));
    const headerLine = fitLine(`${headerLeft}${' '.repeat(gap)}${headerRight}`, W);

    const pendingCnt = app.proposals.filter((p) => p.status === 'pending').length;
    const tabLabels = [
      `1 ${TABS[0]}`,
      `2 ${TABS[1]} (${app.contexts.length})`,
      `3 ${TABS[2]} (${app.handoffs.length})`,
      `4 ${TABS[3]} (${app.wallets.length + (app.primaryWallet ? 1 : 0)}w/${app.secrets.length}s)`,
      `5 ${TABS[4]}${pendingCnt ? ` (${pendingCnt}!)` : ''}`,
      `6 ${TABS[5]}`
    ];
    const tabBar = fitLine(' ' + tabLabels.map((lbl, idx) => {
      if (idx === app.tab) return `${C.inv}${C.bold} ${lbl} ${C.reset}`;
      if (idx === 4 && pendingCnt > 0) return `${C.yellow}${C.bold} ${lbl} ${C.reset}`;
      return `${C.dim} ${lbl} ${C.reset}`;
    }).join(' '), W);

    let lines;
    if (app.tab === 0) {
      const availH = Math.max(8, H - 3);
      const body = renderPromptView(W, availH);
      lines = [
        headerLine,
        tabBar,
        `${C.dim}${'─'.repeat(W)}${C.reset}`,
        ...body.slice(0, availH)
      ];
    } else {
      const bodyH = Math.max(6, H - 6);
      let bodyLines;
      if (app.tab === 1) bodyLines = renderMemory(W, bodyH);
      else if (app.tab === 2) bodyLines = renderHandoffs(W, bodyH);
      else if (app.tab === 3) bodyLines = renderVault(W, bodyH);
      else if (app.tab === 4) bodyLines = renderApprovals(W, bodyH);
      else bodyLines = renderAgents(W, bodyH);

      lines = [
        headerLine,
        tabBar,
        `${C.dim}${'─'.repeat(W)}${C.reset}`,
        ...bodyLines.slice(0, bodyH),
        `${C.dim}${'─'.repeat(W)}${C.reset}`,
        fitLine(` ${app.toast || ''}`, W),
        fitLine(` ${C.bold}↑/↓${C.reset}${C.dim} move  ${C.reset}${C.bold}enter${C.reset}${C.dim} actions  ${C.reset}${C.bold}tab${C.reset}${C.dim} views  ${C.reset}${C.bold}esc${C.reset}${C.dim} prompt  ${C.reset}${C.bold}r${C.reset}${C.dim} refresh  ${C.reset}${C.bold}q${C.reset}${C.dim} quit${C.reset}`, W)
      ];
    }

    while (lines.length < H) lines.push('');
    const out = lines.slice(0, H).map((l) => l + '\x1b[K').join('\n');
    stdout.write('\x1b[H' + out);
  };

  const pickOption = (title, options, subtitle = '', initialIdx = 0) => new Promise((resolve) => {
    if (!options.length) { resolve(null); return; }
    app.inModal = true;
    stdin.removeListener('data', onKey);
    if (stdin.isTTY) {
      stdin.setRawMode(true);
      stdin.resume();
    }
    let idx = Math.max(0, Math.min(options.length - 1, initialIdx));

    const renderPicker = () => {
      const W = Math.max(68, stdout.columns || 90);
      const boxW = Math.min(W - 4, 74);
      const innerW = boxW - 4;
      const lines = [
        '',
        `  ${C.dim}╭─${C.reset} ${C.bold}${clipStr(title, innerW - 2)}${C.reset} ${C.dim}${'─'.repeat(Math.max(1, innerW - visLen(clipStr(title, innerW - 2)) - 2))}╮${C.reset}`
      ];
      if (subtitle) {
        for (const sLn of wrapText(subtitle, innerW)) {
          lines.push(`  ${C.dim}│${C.reset} ${padRight(sLn, innerW)} ${C.dim}│${C.reset}`);
        }
        lines.push(`  ${C.dim}│${'─'.repeat(innerW + 2)}│${C.reset}`);
      }
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        const sel = i === idx;
        const hint = opt.hint ? `  ${opt.hint}` : '';
        const text = clipStr(`${opt.label}${hint}`, innerW - 3);
        if (sel) {
          lines.push(`  ${C.dim}│${C.reset} ${C.inv}${C.bold} ▸ ${padRight(text, innerW - 3)} ${C.reset} ${C.dim}│${C.reset}`);
        } else {
          const col = opt.danger ? C.red : '';
          lines.push(`  ${C.dim}│${C.reset}   ${col}${padRight(text, innerW - 2)}${C.reset} ${C.dim}│${C.reset}`);
        }
      }
      lines.push(`  ${C.dim}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
      lines.push(`  ${C.dim}↑/↓ move   enter confirm   esc cancel${C.reset}`);
      stdout.write('\x1b[2J\x1b[H\x1b[?25l' + lines.map((l) => l + '\x1b[K').join('\n'));
    };

    const finish = (val) => {
      stdin.removeListener('data', onPickKey);
      app.inModal = false;
      stdin.on('data', onKey);
      draw();
      resolve(val);
    };

    const onPickKey = (buf) => {
      for (const k of splitKeyEvents(buf.toString('utf8'))) {
        if (k === '\x1b' || k === '\u0003' || k === 'q') { finish(null); return; }
        if (k === '\x1b[A' || k === 'k') { idx = (idx - 1 + options.length) % options.length; renderPicker(); continue; }
        if (k === '\x1b[B' || k === 'j') { idx = (idx + 1) % options.length; renderPicker(); continue; }
        if (k === '\r' || k === '\n') { finish(options[idx].value); return; }
      }
    };

    stdin.on('data', onPickKey);
    renderPicker();
  });

  const confirmChoice = async (title, subtitle, yesLabel = 'yes, proceed', danger = false) => {
    const choice = await pickOption(title, [
      { value: false, label: 'cancel (go back)', hint: 'no changes made' },
      { value: true, label: yesLabel, danger }
    ], subtitle, 0);
    return choice === true;
  };

  const askTextInput = (title, label, { defaultVal = '', secret = false, hint = '' } = {}) => new Promise((resolve) => {
    app.inModal = true;
    stdin.removeListener('data', onKey);
    if (stdin.isTTY) {
      stdin.setRawMode(true);
      stdin.resume();
    }
    let val = secret ? '' : String(defaultVal || '');

    const renderInput = () => {
      const W = Math.max(68, stdout.columns || 90);
      const boxW = Math.min(W - 4, 74);
      const innerW = boxW - 4;
      const shown = secret ? '•'.repeat(val.length) : val;
      const clipped = shown.length > innerW - 2 ? '…' + shown.slice(-(innerW - 3)) : shown;
      const lines = [
        '',
        `  ${C.dim}╭─${C.reset} ${C.bold}${clipStr(title, innerW - 2)}${C.reset} ${C.dim}${'─'.repeat(Math.max(1, innerW - visLen(clipStr(title, innerW - 2)) - 2))}╮${C.reset}`,
        `  ${C.dim}│${C.reset} ${C.bold}${padRight(clipStr(label, innerW), innerW)}${C.reset} ${C.dim}│${C.reset}`
      ];
      if (hint) {
        for (const hLn of wrapText(hint, innerW)) {
          lines.push(`  ${C.dim}│${C.reset} ${C.dim}${padRight(hLn, innerW)}${C.reset} ${C.dim}│${C.reset}`);
        }
      }
      lines.push(`  ${C.dim}│${'─'.repeat(innerW + 2)}│${C.reset}`);
      lines.push(`  ${C.dim}│${C.reset} ${C.bold}❯${C.reset} ${padRight(clipped + '▌', innerW - 2)} ${C.dim}│${C.reset}`);
      lines.push(`  ${C.dim}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
      lines.push(`  ${C.dim}type or paste value   enter confirm   ctrl+u clear   esc cancel${C.reset}`);
      stdout.write('\x1b[2J\x1b[H\x1b[?25l' + lines.map((l) => l + '\x1b[K').join('\n'));
    };

    const finish = (out) => {
      stdin.removeListener('data', onInKey);
      app.inModal = false;
      stdin.on('data', onKey);
      draw();
      resolve(out);
    };

    const onInKey = (buf) => {
      const s = buf.toString('utf8');
      if (s === '\x1b' || s === '\u0003') { finish(null); return; }
      if (s === '\x1b[A' || s === '\x1b[B' || s === '\x1b[C' || s === '\x1b[D') return;
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') { finish(val.trim()); return; }
        if (ch === '\u0015') { val = ''; continue; }
        if (ch === '\u007f' || ch === '\b') {
          if (val.length > 0) val = [...val].slice(0, -1).join('');
          continue;
        }
        if (ch >= ' ') val += ch;
      }
      renderInput();
    };

    stdin.on('data', onInKey);
    renderInput();
  });

  const runInteractiveSubprocess = async (fn) => {
    app.inModal = true;
    stdin.removeListener('data', onKey);
    leaveAltScreen();
    try {
      await fn();
    } finally {
      app.inModal = false;
      enterAltScreen();
      stdin.on('data', onKey);
      await refreshData(true);
      draw();
    }
  };

  const doNewOrEditContext = async (existing = null) => {
    const slot = existing
      ? existing.slot
      : await askTextInput('New Memory Note (1/4)', 'Slot name', { defaultVal: 'projects/', hint: 'Examples: projects/app, memory/roadmap, specs/api' });
    if (!slot) return;
    const title = await askTextInput(existing ? `Edit ${slot} (1/3)` : 'New Memory Note (2/4)', 'Title', { defaultVal: existing?.title || slot });
    if (title === null) return;
    const body = await askTextInput(existing ? `Edit ${slot} (2/3)` : 'New Memory Note (3/4)', 'Content', { defaultVal: existing?.body || '', hint: 'Stored E2E3-encrypted on your Octra Circle' });
    if (body === null) return;
    const pinChoice = await pickOption(existing ? `Edit ${slot} (3/3)` : 'New Memory Note (4/4)', [
      { value: false, label: 'Standard note', hint: 'Sorted by latest update' },
      { value: true, label: '★ Pin at top of Memory', hint: 'Always visible first' }
    ], `Slot: ${slot}`, existing?.pinned ? 1 : 0);
    if (pinChoice === null) return;
    setToast(`Encrypting and saving "${slot}" onchain...`); draw();
    const res = await client.putContext({
      slot,
      title: title || slot,
      body,
      pin: pinChoice,
      tags: existing?.tags || [],
      agent: client.handle || 'owner'
    });
    app.rawCtxCache.delete(res.cid);
    await refreshData(true);
    const msg = `Saved ${res.slot} (rev ${res.rev}, tx ${res.tx_hash?.slice(0, 12)})`;
    pushFeed('ok', msg);
    setToast(msg, 'ok');
    draw();
  };

  const doNewHandoff = async () => {
    const toAgent = await pickOption('New Handoff (1/4): Choose Target Agent', AGENT_TARGET_OPTIONS);
    if (toAgent === null) return;
    const title = await askTextInput('New Handoff (2/4)', 'Task title', { hint: 'Short clear description of what the agent should do' });
    if (!title) return;
    const summary = await askTextInput('New Handoff (3/4)', 'Instructions / context summary', { hint: 'Optional details for the receiving agent' });
    if (summary === null) return;
    const ctxOpts = [
      { value: '', label: 'None', hint: 'Do not link a specific memory note' },
      ...app.contexts.slice(0, 10).map((c) => ({ value: c.slot, label: c.slot, hint: clipStr(c.title, 34) }))
    ];
    const ctxSlot = await pickOption('New Handoff (4/4): Link a Memory Note?', ctxOpts);
    if (ctxSlot === null) return;
    const priority = await pickOption('Handoff Priority', PRIORITY_OPTIONS);
    if (priority === null) return;
    setToast('Creating encrypted handoff onchain...'); draw();
    const res = await client.createHandoff({
      fromAgent: client.handle || 'owner',
      toAgent,
      title,
      summary,
      ctxSlot,
      priority
    });
    await refreshData(true);
    const msg = `Created handoff #${res.hid} -> ${toAgent} (tx ${res.tx_hash?.slice(0, 12)})`;
    pushFeed('ok', msg);
    setToast(msg, 'ok');
    draw();
  };

  const doImportWallet = async () => {
    const chain = await pickOption('Import External Wallet (1/3): Select Chain', SIGNER_CHAINS, 'Private key stays E2E3-encrypted in your Circle; AI agents never see it.');
    if (!chain) return;
    const name = await askTextInput('Import External Wallet (2/3)', 'Wallet label', { defaultVal: `${chain}-main`, hint: 'Short friendly name (e.g. base-ops, sol-main)' });
    if (!name) return;
    const keyHint = chain.startsWith('sol')
      ? 'Paste Phantom/Solflare base58 key, Solana CLI JSON [array], or hex seed (masked)'
      : (chain.startsWith('octra') ? 'Paste base64 Ed25519 key or Octra wallet JSON (masked)' : 'Paste 64-char hex private key with or without 0x (masked)');
    const secretInput = await askTextInput('Import External Wallet (3/3)', 'Private key (masked)', { secret: true, hint: keyHint });
    if (!secretInput) return;
    setToast(`Encrypting and storing ${chain} wallet "${name}" onchain...`); draw();
    const res = await client.importWallet({ name, chain, secretInput });
    await refreshData(true);
    const msg = `Imported ${res.chain} wallet "${res.name}" -> ${shortAddr(res.address, 10, 6)}`;
    pushFeed('ok', msg);
    setToast(msg, 'ok');
    draw();
  };

  const doGenerateWallet = async () => {
    const chain = await pickOption('Generate New Wallet (1/2): Select Chain', SIGNER_CHAINS, 'Protected by create-only CAS so existing keys cannot be overwritten.');
    if (!chain) return;
    const name = await askTextInput('Generate New Wallet (2/2)', 'Wallet label', { defaultVal: `${chain}-wallet`, hint: 'Unique name in your encrypted vault' });
    if (!name) return;
    setToast(`Generating and encrypting ${chain} wallet "${name}"...`); draw();
    const res = await client.createWallet({ name, chain });
    await refreshData(true);
    const msg = `Created ${res.chain} wallet "${res.name}": ${res.address}`;
    pushFeed('ok', msg);
    setToast(msg, 'ok');
    draw();
  };

  const doAddWatchWallet = async () => {
    const chain = await pickOption('Add Watch-Only Wallet (1/3): Select Chain', ALL_WATCH_CHAINS);
    if (!chain) return;
    const name = await askTextInput('Add Watch-Only Wallet (2/3)', 'Wallet label', { defaultVal: `${chain}-watch` });
    if (!name) return;
    const address = await askTextInput('Add Watch-Only Wallet (3/3)', 'Public address');
    if (!address) return;
    setToast(`Saving watch-only wallet "${name}"...`); draw();
    const res = await client.addWatchWallet({ name, chain, address });
    await refreshData(true);
    const msg = `Added watch wallet "${res.name}" (${res.chain}): ${res.address}`;
    pushFeed('ok', msg);
    setToast(msg, 'ok');
    draw();
  };

  const doNewSecret = async (existing = null) => {
    const name = existing
      ? existing.name
      : await askTextInput('Store Encrypted Secret (1/3)', 'Secret name', { hint: 'Examples: api/stripe, env/prod, ssh/deploy' });
    if (!name) return;
    const policy = await pickOption('Store Encrypted Secret (2/3): Access Policy', POLICY_OPTIONS, `Secret: ${name}`, existing ? Math.max(0, POLICY_OPTIONS.findIndex((p) => p.value === existing.policy)) : 0);
    if (!policy) return;
    const value = await askTextInput('Store Encrypted Secret (3/3)', 'Secret value (masked)', { secret: true });
    if (value === null) return;
    setToast(`Encrypting secret "${name}"...`); draw();
    const res = await client.putSecret({ name, policy, value, description: existing?.description || '' });
    await refreshData(true);
    const msg = `Stored secret "${res.name}" (${res.policy})`;
    pushFeed('ok', msg);
    setToast(msg, 'ok');
    draw();
  };

  const doSendFromWallet = async (w) => {
    if (w.has_signer === false) { setToast(`"${w.name}" is watch-only. Import its private key first.`, 'err'); draw(); return; }
    const isOctra = w.chain.startsWith('octra');
    const isSol = w.chain.startsWith('sol');
    const unit = isOctra ? 'OCT' : (isSol ? 'SOL' : 'ETH');
    const steps = (isOctra || isSol) ? 2 : 3;
    const toHint = isOctra
      ? 'oct... address, stored wallet name, or Circle member handle'
      : (isSol ? 'Solana base58 address or stored wallet label' : '0x... address, contract, or stored wallet label');
    const to = await askTextInput(`Send from ${w.name} (${w.chain}) (1/${steps})`, 'Recipient address or label', { hint: toHint });
    if (!to) return;
    const amount = await askTextInput(`Send from ${w.name} (${w.chain}) (2/${steps})`, `Amount in ${unit}`, { defaultVal: isOctra ? '1' : '0.01', hint: `Decimal amount in ${unit}` });
    if (amount === null) return;
    let data = '0x';
    if (!isSol && !isOctra) {
      const dIn = await askTextInput(`Send from ${w.name} (${w.chain}) (3/3)`, 'Calldata hex (optional)', { defaultVal: '0x', hint: 'Leave 0x for a standard transfer, or paste ABI-encoded calldata' });
      if (dIn === null) return;
      data = dIn || '0x';
    }
    setToast(`Simulating ${w.chain} transaction...`); draw();
    const prep = await client.prepareWalletTx({ name: w.name, to, amount, data });
    const pr = prep.prepared;
    const resolvedLine = pr.recipient_resolved ? `\nResolved: ${pr.recipient_resolved}` : '';
    const ok = await confirmChoice(
      `Confirm ${w.chain.toUpperCase()} Broadcast`,
      `From: ${w.name} (${shortAddr(pr.from, 8, 6)})\nTo: ${pr.to}${resolvedLine}\nAmount: ${pr.amount} ${pr.unit}  |  Est. Fee: ${pr.estimated_fee}\nDry-run: ${pr.simulation_ok ? 'PASSED' : 'FAILED: ' + pr.simulation_output}`,
      'Sign in RAM & Broadcast Transaction',
      true
    );
    if (!ok) { setToast('Transaction cancelled.', 'warn'); draw(); return; }
    setToast('Signing in RAM and broadcasting...'); draw();
    const sent = await client.executePreparedWalletTx(w.name, pr);
    app.balances.delete(w.name);
    await refreshData(true);
    const msg = `Broadcast ${sent.chain} tx: ${sent.tx_hash}`;
    pushFeed('ok', msg);
    setToast(msg, 'ok');
    draw();
  };

  const doCallCircleFromWallet = async (w) => {
    if (w.has_signer === false) { setToast(`"${w.name}" is watch-only.`, 'err'); draw(); return; }
    const circleId = await askTextInput(`Call Octra Circle (${w.name}) (1/3)`, 'Target Circle ID', { defaultVal: client.circleId, hint: 'oct... Circle contract address' });
    if (!circleId) return;
    const method = await askTextInput(`Call Octra Circle (${w.name}) (2/3)`, 'Method name', { hint: 'e.g. post_message, put_context, custom contract method' });
    if (!method) return;
    const paramsRaw = await askTextInput(`Call Octra Circle (${w.name}) (3/3)`, 'Params JSON array', { defaultVal: '[]', hint: 'JSON array of method arguments, e.g. ["arg1", 42]' });
    if (paramsRaw === null) return;
    const params = paramsRaw.trim() ? JSON.parse(paramsRaw) : [];
    setToast(`Simulating Circle call ${method}...`); draw();
    const prep = await client.prepareWalletTx({ name: w.name, to: circleId, method, params: Array.isArray(params) ? params : [params] });
    const pr = prep.prepared;
    const ok = await confirmChoice(
      `Confirm Octra Circle Call`,
      `From: ${w.name} (${shortAddr(pr.from, 8, 6)})\nCircle: ${pr.to}\nMethod: ${pr.method}(${JSON.stringify(pr.params)})\nEst. Fee: ${pr.estimated_fee}  |  ${pr.simulation_output}`,
      'Sign in RAM & Call Circle',
      true
    );
    if (!ok) { setToast('Circle call cancelled.', 'warn'); draw(); return; }
    setToast(`Calling ${pr.method} on ${shortAddr(pr.to, 8, 6)}...`); draw();
    const sent = await client.executePreparedWalletTx(w.name, pr);
    app.balances.delete(w.name);
    await refreshData(true);
    const msg = `Circle call ${pr.method} confirmed: ${sent.tx_hash}`;
    pushFeed('ok', msg);
    setToast(msg, 'ok');
    draw();
  };

  const doSignWithWallet = async (w) => {
    if (w.has_signer === false) { setToast(`"${w.name}" is watch-only.`, 'err'); draw(); return; }
    const msg = await askTextInput(`Sign Message (${w.name} · ${w.chain})`, 'Message to sign');
    if (!msg) return;
    const res = await client.signWalletMessage(w.name, msg);
    const out = `Signed with ${w.name}: ${res.signature || res.signature_b58}`;
    pushFeed('ok', out);
    setToast(out, 'ok');
    draw();
  };

  const doGuidedSend = async () => {
    const signers = [
      ...(app.primaryWallet ? [app.primaryWallet] : []),
      ...app.wallets.filter((w) => w.has_signer !== false)
    ];
    if (signers.length === 1) {
      await doSendFromWallet(signers[0]);
      return;
    }
    const chosen = await pickOption('Choose Wallet to Send From', signers.map((w) => ({
      value: w.name,
      label: w.is_primary ? `★ octra (${w.chain})` : `${w.name} (${w.chain})`,
      hint: shortAddr(w.address, 10, 6)
    })));
    if (!chosen) return;
    const target = signers.find((w) => w.name === chosen);
    if (target) await doSendFromWallet(target);
  };

  const doSettingsMenu = async () => {
    const action = await pickOption('Settings & Maintenance', [
      { value: 'members', label: 'View Authorized Circle Members', hint: 'Onchain allowlist' },
      { value: 'withdraw', label: 'Withdraw Operating OCT', hint: `Balance: ${app.status?.balance ?? '?'} OCT` },
      { value: 'passwd', label: 'Change Workspace Password', hint: 'Re-wraps all epochs + V2 vault' },
      { value: 'rotate', label: 'Rotate Key Epoch / Revoke Member', hint: 'Generates new E2E3 epoch key' },
      { value: 'lock_quit', label: 'Lock RAM Daemon & Quit', hint: 'Wipes unlocked keys immediately', danger: true }
    ]);
    if (!action) return;
    if (action === 'members') {
      const m = await client.listAllMembers();
      await pickOption(`Authorized Members (${m.members.length})`, m.members.map((x) => ({
        value: x.addr,
        label: `${x.allowed ? 'ALLOW' : 'REVOKED'}  role=${x.role}  ${x.addr}`
      })), 'Press Enter or Esc to return');
    } else if (action === 'withdraw') {
      const to = await askTextInput('Withdraw OCT (1/2)', 'Destination oct... address');
      if (!to) return;
      const amt = await askTextInput('Withdraw OCT (2/2)', 'Amount in OCT', { hint: `Available: ${app.status?.balance ?? '?'} OCT` });
      if (!amt) return;
      const ok = await confirmChoice('Confirm OCT Withdrawal', `Send ${amt} OCT to ${to}?`, `Withdraw ${amt} OCT`, true);
      if (!ok) return;
      const res = await client.withdrawOct(to, amt);
      await refreshData(true);
      const msg = `Withdrew ${amt} OCT (tx ${res.tx_hash?.slice(0, 12)})`;
      pushFeed('ok', msg);
      setToast(msg, 'ok');
      draw();
    } else if (action === 'passwd') {
      const p1 = await askTextInput('Change Workspace Password (1/2)', 'New password (12+ chars)', { secret: true });
      if (!p1) return;
      const p2 = await askTextInput('Change Workspace Password (2/2)', 'Confirm new password', { secret: true });
      if (p1 !== p2) throw new Error('passwords do not match');
      setToast('Re-wrapping all epochs & vault onchain...'); draw();
      const res = await client.changePassword(p1);
      const msg = `Password rotated (${res.rewrapped_epochs} epochs re-wrapped)`;
      pushFeed('ok', msg);
      setToast(msg, 'ok');
      draw();
    } else if (action === 'rotate') {
      const rev = await askTextInput('Rotate Key Epoch', 'Optional member oct... address to revoke', { hint: 'Leave empty to rotate key epoch without revoking anyone' });
      if (rev === null) return;
      const ok = await confirmChoice('Confirm Key Rotation', rev ? `Rotate key epoch and revoke ${rev}?` : 'Rotate workspace key to next epoch?', 'Rotate Key Epoch', true);
      if (!ok) return;
      const res = await client.rotateKeyEpoch({ revokeAddr: rev });
      await refreshData(true);
      const msg = `Rotated to key_epoch=${res.key_epoch}`;
      pushFeed('ok', msg);
      setToast(msg, 'ok');
      draw();
    } else if (action === 'lock_quit') {
      await shutdown(true);
    }
  };

  const doAgentAction = async (id) => {
    const disp = agentDisplayName(id);
    const s = app.subs.find((x) => x.id === id) || { id, authenticated: false, wired: false };
    const openHs = app.handoffs.filter((h) => h.status === 'open' || h.status === 'claimed');
    const opts = [
      ...(s.authenticated ? [{ value: 'default', label: `set ${disp} as default prompt agent`, hint: 'used when you enter open-ended prompts' }] : []),
      { value: 'launch', label: `launch ${disp} interactively`, hint: 'injects decrypted circle memory & 21 mcp tools' },
      ...(openHs.length ? [{ value: 'launch_hf', label: `launch ${disp} on an open handoff...`, hint: `${openHs.length} active` }] : []),
      { value: 'connect', label: s.wired ? `re-wire ${disp} mcp / login` : `connect & wire ${disp}`, hint: 'zero secrets in agent config' },
      { value: 'disconnect', label: `disconnect ${disp}`, hint: 'remove mcp/skill hook', danger: true }
    ];
    const act = await pickOption(`agent: ${disp}`, opts, s.detail || 'not signed in');
    if (!act) return;
    if (act === 'default') {
      app.activeAgent = id;
      setToast(`default prompt agent set to ${disp}`, 'ok');
      draw();
    } else if (act === 'launch') {
      await runInteractiveSubprocess(async () => {
        await launchAgent(id, { client, cloudCliPath });
      });
    } else if (act === 'launch_hf') {
      const hid = await pickOption(`pick handoff for ${disp}`, openHs.map((h) => ({
        value: h.hid,
        label: `#${h.hid} [${h.status}] ${clipStr(h.title, 42)}`,
        hint: `${agentDisplayName(h.from_agent || '?')} -> ${agentDisplayName(h.to_agent)}`
      })));
      if (!hid) return;
      const targetH = openHs.find((h) => h.hid === hid);
      await runInteractiveSubprocess(async () => {
        await launchAgent(id, { client, handoffId: hid, claim: targetH?.status === 'open', cloudCliPath });
      });
    } else if (act === 'connect') {
      await runInteractiveSubprocess(async () => {
        const res = await connectAgent(id, { cloudCliPath });
        console.log(res.ok ? `✓ ${disp}: ${res.wired.detail}` : `✗ ${disp}: ${res.error}`);
      });
      await refreshData(true, true);
    } else if (act === 'disconnect') {
      unwireAgentIntegration(id);
      await refreshData(true, true);
      setToast(`disconnected ${disp}`, 'warn');
      draw();
    }
  };

  const runSlashCommand = async (raw) => {
    const parts = raw.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const rest = parts.slice(1).join(' ').trim();

    if (cmd === '/quit' || cmd === '/exit' || cmd === '/q') {
      await shutdown(false);
      return;
    }
    if (cmd === '/lock') {
      await shutdown(true);
      return;
    }
    if (cmd === '/clear') {
      app.feed = [];
      app.feedScroll = 0;
      setToast('Cleared feed', 'ok');
      draw();
      return;
    }
    if (cmd === '/refresh' || cmd === '/sync') {
      await refreshData(false, true);
      return;
    }
    if (cmd === '/help' || cmd === '/?') {
      pushFeed('info', [
        'Built-in instant intents:',
        '  send 2 oct to <oct...|wallet|handle>         transfer OCT from built-in octra wallet',
        '  send 0.01 eth on base to 0x...               cross-chain transfer (simulates + asks approval)',
        '  call circle <oct...> <method> [json_params]  invoke any Octra Circle contract method',
        '  view circle <oct...> <method> [json_params]  read-only Circle view call',
        '  sign with octra: <message>                   sign off-chain message in RAM',
        '  handoff to codex: <task>                     create encrypted cross-agent handoff',
        '  remember projects/app: <note>                save E2E3 memory slot onchain',
        '  check balances  |  my address  |  approve <id>  |  reject <id>',
        '',
        'Slash commands:',
        ...SLASH_COMMANDS.map((c) => `  ${c.cmd.padEnd(13)} ${c.desc}`),
        '',
        `Any other prompt runs through your active AI agent (${app.activeAgent || 'none'}) with decrypted Circle context and 21 MCP tools.`
      ].join('\n'));
      draw();
      return;
    }
    if (cmd === '/send') { await doGuidedSend(); return; }
    if (cmd === '/settings') { await doSettingsMenu(); return; }
    if (cmd === '/secret') { await doNewSecret(null); return; }
    if (cmd === '/import') { await doImportWallet(); return; }
    if (cmd === '/new-wallet') { await doGenerateWallet(); return; }
    if (cmd === '/watch') { await doAddWatchWallet(); return; }
    if (cmd === '/memory' || cmd === '/mem') {
      if (rest === 'new') await doNewOrEditContext(null);
      else { app.tab = 1; draw(); }
      return;
    }
    if (cmd === '/handoffs' || cmd === '/handoff' || cmd === '/hf') {
      if (rest === 'new') await doNewHandoff();
      else { app.tab = 2; draw(); }
      return;
    }
    if (cmd === '/wallet' || cmd === '/wallets' || cmd === '/vault') {
      if (rest === 'import') await doImportWallet();
      else if (rest === 'new') await doGenerateWallet();
      else if (rest === 'watch') await doAddWatchWallet();
      else { app.tab = 3; draw(); }
      return;
    }
    if (cmd === '/approvals' || cmd === '/proposals') {
      app.tab = 4;
      draw();
      return;
    }
    if (cmd === '/agents' || cmd === '/subs') {
      app.tab = 5;
      draw();
      return;
    }
    if (cmd === '/agent') {
      if (!rest) {
        const chosen = await pickOption('choose default prompt agent', AGENT_IDS.map((id) => {
          const s = app.subs.find((x) => x.id === id);
          return { value: id, label: agentDisplayName(id), hint: s?.detail || 'not signed in' };
        }));
        if (chosen) {
          app.activeAgent = chosen;
          pushFeed('ok', `default prompt agent set to ${agentDisplayName(chosen)}`);
        }
        draw();
        return;
      }
      const normId = resolveAgentId(rest, false);
      if (!AGENT_IDS.includes(normId)) throw new Error(`unknown agent "${rest}" (choose: claude, codex, kimi, antigravity)`);
      app.activeAgent = normId;
      pushFeed('ok', `default prompt agent set to ${agentDisplayName(app.activeAgent)}`);
      setToast(`active agent: ${agentDisplayName(app.activeAgent)}`, 'ok');
      draw();
      return;
    }
    const maybeAgent = resolveAgentId(cmd.slice(1), false);
    if (AGENT_IDS.includes(maybeAgent)) {
      const targetId = maybeAgent;
      if (!rest) {
        await runInteractiveSubprocess(async () => {
          await launchAgent(targetId, { client, cloudCliPath });
        });
        return;
      }
      app.busyLabel = `asking ${agentDisplayName(targetId)}...`;
      draw();
      const res = await launchAgent(targetId, { client, prompt: rest, printMode: true, cloudCliPath });
      const output = res.stdout || res.stderr || `(no output, exit ${res.code})`;
      pushFeed('agent', `[${agentDisplayName(targetId)}]\n${output}`);
      await refreshData(true);
      draw();
      return;
    }
    throw new Error(`unknown slash command "${cmd}" (type /help)`);
  };

  const submitPrompt = async (rawText) => {
    const text = String(rawText || '').trim();
    if (!text) return;
    if (!app.history.length || app.history[app.history.length - 1] !== text) {
      app.history.push(text);
      if (app.history.length > 100) app.history.shift();
    }
    app.histIdx = -1;
    app.input = '';
    app.inputPos = 0;
    app.slashIdx = 0;

    if (text.startsWith('/')) {
      const cmdOnly = text.split(/\s+/)[0].toLowerCase();
      if (!['/quit', '/exit', '/q', '/lock', '/clear'].includes(cmdOnly)) {
        pushFeed('user', text);
      }
      draw();
      await runSlashCommand(text);
      return;
    }

    pushFeed('user', text);
    const parsed = tryParseIntent(text);
    if (parsed) {
      app.busyLabel = `Running intent (${parsed.action})...`;
      draw();
      const res = await executeIntent(client, text, {
        agent: client.handle || 'owner',
        listProposals: async () => (app.sess ? sessionCall('wallet_proposals', { status: 'all' }) : { total: 0, proposals: [] }),
        approveProposal: async (id) => sessionCall('wallet_approve', { id }),
        rejectProposal: async (id, reason) => sessionCall('wallet_reject', { id, reason })
      });

      if (res.requires_approval && res.prepared) {
        const pr = res.prepared.prepared;
        const details = pr.op === 'circle_call'
          ? `Wallet: ${res.prepared.wallet} (${pr.chain})\nCircle: ${pr.to}\nMethod: ${pr.method}(${JSON.stringify(pr.params || [])})\nEst. Fee: ${pr.estimated_fee}\nDry-run: ${pr.simulation_ok ? 'PASSED' : 'FAILED'} (${pr.simulation_output})`
          : `Wallet: ${res.prepared.wallet} (${pr.chain})\nTo: ${pr.to}${pr.recipient_resolved ? '\nResolved: ' + pr.recipient_resolved : ''}\nAmount: ${pr.amount} ${pr.unit}  |  Est. Fee: ${pr.estimated_fee}\nDry-run: ${pr.simulation_ok ? 'PASSED' : 'FAILED'} (${pr.simulation_output})`;
        const ok = await confirmChoice(`Approve: ${clipStr(text, 48)}`, details, 'Approve, Sign in RAM & Broadcast', true);
        if (!ok) {
          pushFeed('warn', 'Cancelled before signing.');
          setToast('Cancelled.', 'warn');
          draw();
          return;
        }
        app.busyLabel = `Signing and broadcasting on ${pr.chain}...`;
        draw();
        const sent = await client.executePreparedWalletTx(res.prepared.wallet, pr);
        app.balances.delete(res.prepared.wallet);
        await refreshData(true);
        const msg = sent.op === 'circle_call'
          ? `Circle call ${sent.method}() confirmed on ${sent.chain}: ${sent.tx_hash}`
          : `Sent ${sent.amount} ${sent.unit} -> ${sent.to} (${sent.chain}) tx: ${sent.tx_hash}`;
        pushFeed('ok', msg);
        setToast(msg, 'ok');
        draw();
        return;
      }

      if (res.requires_approval && res.prepared_sign) {
        const ok = await confirmChoice(
          `Approve Message Signature (${res.prepared_sign.name})`,
          `Message: ${res.prepared_sign.message}`,
          'Sign Message in RAM',
          true
        );
        if (!ok) {
          pushFeed('warn', 'Signature cancelled.');
          draw();
          return;
        }
        const sig = await client.signWalletMessage(res.prepared_sign.name, res.prepared_sign.message);
        pushFeed('ok', `Signed (${sig.scheme || sig.chain}): ${sig.signature || sig.signature_b58}`);
        draw();
        return;
      }

      const act = res.intent?.action;
      if (act === 'address') {
        const pm = res.result.primary_wallet;
        const lines = [
          `Circle ID : ${res.result.circle_id}`,
          `octra (*) : ${pm.address} (${pm.chain})`
        ];
        for (const w of (res.result.wallets || [])) {
          lines.push(`${w.name.padEnd(9)} : ${w.address} (${w.chain}${w.has_signer === false ? ', watch-only' : ''})`);
        }
        pushFeed('agent', lines.join('\n'));
      } else if (act === 'balances_all') {
        const rows = res.result?.balances || [];
        const lines = [];
        for (const b of rows) {
          if (b && b.name && !b.error) {
            app.balances.set(b.name, b);
            lines.push(`${b.name.padEnd(12)} ${(`${b.balance} ${b.unit}`).padEnd(16)} ${b.chain.padEnd(13)} ${b.address}`);
          } else if (b) {
            lines.push(`${b.name.padEnd(12)} error: ${b.error}`);
          }
        }
        pushFeed('agent', lines.join('\n') || '(no wallets)');
      } else if (act === 'balance') {
        const b = res.result;
        if (b?.name) app.balances.set(b.name, b);
        pushFeed('agent', `${b.name} (${b.chain}): ${b.balance} ${b.unit}  ${b.address}`);
      } else if (act === 'handoff_create') {
        await refreshData(true);
        pushFeed('ok', `Created handoff #${res.result?.hid} -> ${res.intent?.to_agent} (tx ${res.result?.tx_hash?.slice(0, 12)})`);
      } else if (act === 'ctx_put') {
        await refreshData(true);
        pushFeed('ok', `Saved encrypted memory "${res.result?.slot}" (rev ${res.result?.rev}, tx ${res.result?.tx_hash?.slice(0, 12)})`);
      } else if (act === 'circle_view') {
        pushFeed('agent', JSON.stringify(res.result, null, 2));
      } else if (act === 'approve_proposal') {
        await refreshData(true);
        const p = res.result?.proposal;
        pushFeed('ok', `Executed proposal #${p?.id}: ${p?.result?.tx_hash || p?.result?.signature || p?.result?.signature_b58 || 'ok'}`);
      } else if (act === 'reject_proposal') {
        await refreshData(true);
        pushFeed('warn', `Rejected proposal #${res.result?.proposal?.id}`);
      } else if (act === 'list_wallets') {
        await refreshData(true);
        const lines = [];
        if (res.result?.primary_wallet) lines.push(`★ octra (${res.result.primary_wallet.chain})  ${res.result.primary_wallet.address}`);
        for (const w of (res.result?.wallets || [])) lines.push(`  ${w.name} (${w.chain})  ${w.address}`);
        pushFeed('agent', lines.join('\n'));
      } else if (act === 'list_handoffs') {
        await refreshData(true);
        const hs = res.result?.handoffs || [];
        pushFeed('agent', hs.length ? hs.map((h) => `#${h.hid} [${h.status}] ${h.from_agent || '?'}->${h.to_agent} ${h.title}`).join('\n') : '(no handoffs)');
      } else if (act === 'list_contexts') {
        await refreshData(true);
        const cs = res.result?.contexts || [];
        pushFeed('agent', cs.length ? cs.map((c) => `${c.pinned ? '★' : ' '} ${c.slot} (r${c.rev}) ${c.title}`).join('\n') : '(no memory notes)');
      } else if (act === 'list_proposals') {
        await refreshData(true);
        const ps = res.result?.proposals || [];
        pushFeed('agent', ps.length ? ps.map((p) => `#${p.id} [${p.status}] ${p.kind} ${p.wallet} (${p.chain}) by ${p.agent}`).join('\n') : '(no proposals)');
      } else if (act === 'status') {
        await refreshData(true);
        const st = res.result;
        pushFeed('agent', `Workspace: ${st.info?.name || 'Octra'} | Circle: ${st.circle_id} | Balance: ${st.balance} OCT | Key epoch: ${st.meta?.key_epoch} | KV: ${st.meta?.kv_entries} entries`);
      } else {
        pushFeed('agent', JSON.stringify(res.result, null, 2));
      }
      draw();
      return;
    }

    pickDefaultAgent();
    if (!app.activeAgent) {
      pushFeed('warn', 'no ai agent subscription is signed in yet. type /agents to connect claude code, codex, kimi, or antigravity, or type /help for built-in intents.');
      draw();
      return;
    }

    app.busyLabel = `thinking with ${agentDisplayName(app.activeAgent)} (21 mcp tools active)...`;
    draw();
    const res = await launchAgent(app.activeAgent, {
      client,
      prompt: text,
      printMode: true,
      cloudCliPath
    });
    const out = res.stdout || res.stderr || `(no output, exit ${res.code})`;
    pushFeed('agent', `[${agentDisplayName(app.activeAgent)}]\n${out}`);
    await refreshData(true);
    const pendingNow = app.proposals.filter((p) => p.status === 'pending');
    if (pendingNow.length) {
      pushFeed('warn', `${pendingNow.length} pending approval(s) queued: type "approve ${pendingNow[0].id}" or "/approvals" to review.`);
    }
    draw();
  };

  const handleEnterBrowse = async () => {
    if (app.tab === 1) {
      const sel = memoryItems()[app.cursor[1]];
      if (!sel) return;
      if (sel.itemKind === 'action') { await doNewOrEditContext(null); return; }
      const cur = sel.data;
      const act = await pickOption(`Memory: ${cur.slot}`, [
        { value: 'edit', label: 'Edit content & title', hint: `Current rev ${cur.rev}` },
        { value: 'pin', label: cur.pinned ? 'Unpin from top' : '★ Pin at top' },
        { value: 'cipher', label: app.showRawCipher ? 'Switch to Decrypted Plaintext view' : 'Inspect Raw Onchain E2E3 Ciphertext', hint: 'Prove zero plaintext leaks' },
        { value: 'archive', label: 'Archive this memory note', danger: true }
      ]);
      if (!act) return;
      if (act === 'edit') await doNewOrEditContext(cur);
      else if (act === 'pin') {
        await client.putContext({ slot: cur.slot, title: cur.title, body: cur.body, tags: cur.tags, pin: !cur.pinned, expectedRev: cur.rev, agent: client.handle || 'owner' });
        await refreshData(true);
        setToast(`${cur.pinned ? 'Unpinned' : 'Pinned'} ${cur.slot}`, 'ok');
        draw();
      } else if (act === 'cipher') {
        app.showRawCipher = !app.showRawCipher;
        app.scroll = 0;
        await loadSelectedDetails();
        draw();
      } else if (act === 'archive') {
        const ok = await confirmChoice(`Archive "${cur.slot}"?`, 'The note will be hidden from active memory lists.', 'Archive Note', true);
        if (!ok) return;
        await client.putContext({ slot: cur.slot, title: cur.title, body: cur.body, expectedRev: cur.rev, archive: true, agent: client.handle || 'owner' });
        await refreshData(true);
        setToast(`Archived ${cur.slot}`, 'ok');
        draw();
      }
      return;
    }

    if (app.tab === 2) {
      const sel = handoffItems()[app.cursor[2]];
      if (!sel) return;
      if (sel.itemKind === 'action') { await doNewHandoff(); return; }
      const cur = sel.data;
      const targetAgent = AGENT_IDS.includes(cur.to_agent) ? cur.to_agent : (app.activeAgent || 'claude');
      const act = await pickOption(`Handoff #${cur.hid}: ${clipStr(cur.title, 40)}`, [
        { value: 'launch', label: `Launch ${targetAgent} on this handoff`, hint: 'Claims lease if open and injects context' },
        { value: 'claim', label: 'Claim / Renew lease', hint: '300 epochs lease' },
        { value: 'note', label: 'Add encrypted checkpoint note' },
        { value: 'done', label: 'Mark completed (done)' },
        { value: 'release', label: 'Release lease back to open' }
      ], `Status: ${cur.status}  |  Route: ${cur.from_agent || '?'} -> ${cur.to_agent}`);
      if (!act) return;
      if (act === 'launch') {
        await runInteractiveSubprocess(async () => {
          await launchAgent(targetAgent, { client, handoffId: cur.hid, claim: cur.status === 'open', cloudCliPath });
        });
      } else if (act === 'claim') {
        setToast(`Claiming handoff #${cur.hid}...`); draw();
        const res = await client.claimHandoff(cur.hid, { lease: 300, agent: client.handle || 'owner' });
        app.handoffCache.delete(cur.hid);
        await refreshData(true);
        setToast(`Claimed #${cur.hid} until epoch ${res.lease_until}`, 'ok');
        draw();
      } else if (act === 'note') {
        const body = await askTextInput(`Checkpoint Note (#${cur.hid})`, 'Progress note');
        if (!body) return;
        await client.addHandoffNote(cur.hid, { agent: client.handle || 'owner', body });
        app.handoffCache.delete(cur.hid);
        await refreshData(true);
        setToast(`Added note to #${cur.hid}`, 'ok');
        draw();
      } else if (act === 'done') {
        const summary = await askTextInput(`Complete Handoff #${cur.hid}`, 'Completion summary', { defaultVal: 'completed' });
        if (summary === null) return;
        await client.updateHandoffStatus(cur.hid, 'done', { agent: client.handle || 'owner', summary: summary || 'completed' });
        app.handoffCache.delete(cur.hid);
        await refreshData(true);
        setToast(`Marked handoff #${cur.hid} done`, 'ok');
        draw();
      } else if (act === 'release') {
        await client.updateHandoffStatus(cur.hid, 'release', { agent: client.handle || 'owner' });
        app.handoffCache.delete(cur.hid);
        await refreshData(true);
        setToast(`Released #${cur.hid} back to open`, 'ok');
        draw();
      }
      return;
    }

    if (app.tab === 3) {
      const sel = vaultItems()[app.cursor[3]];
      if (!sel) return;
      if (sel.itemKind === 'action') {
        if (sel.actionId === 'import_wal') await doImportWallet();
        else if (sel.actionId === 'gen_wal') await doGenerateWallet();
        else if (sel.actionId === 'watch_wal') await doAddWatchWallet();
        else if (sel.actionId === 'new_sec') await doNewSecret(null);
        return;
      }
      if (sel.itemKind === 'wallet') {
        const w = sel.data;
        const isOctra = w.chain.startsWith('octra');
        const menuOpts = isOctra
          ? [
              { value: 'balance', label: 'Refresh live OCT balance', hint: `Query ${w.chain} RPC` },
              ...(w.has_signer !== false ? [
                { value: 'send', label: 'Send OCT transfer', hint: 'Supports oct... address, wallet label, or Circle handle' },
                { value: 'circle_call', label: 'Call an Octra Circle method', hint: 'Simulates balance & signs in RAM' },
                { value: 'sign', label: 'Sign Octra Ed25519 message', hint: 'Off-chain cryptographic attestation' }
              ] : []),
              ...(!w.is_primary ? [{ value: 'archive', label: 'Archive wallet', danger: true }] : [])
            ]
          : [
              { value: 'balance', label: 'Refresh live native balance', hint: `Query ${w.chain} RPC` },
              { value: 'tokens', label: w.chain.startsWith('sol') ? 'Check SPL token balances' : 'Check ERC-20 token balances' },
              ...(w.has_signer !== false ? [
                { value: 'send', label: 'Send transfer / smart-contract call', hint: 'Simulates first before signing' },
                { value: 'sign', label: 'Sign off-chain message', hint: w.chain.startsWith('sol') ? 'Ed25519' : 'EIP-191 personal_sign' }
              ] : []),
              { value: 'archive', label: 'Archive wallet', danger: true }
            ];
        const act = await pickOption(`Wallet: ${w.name} (${w.chain})`, menuOpts, shortAddr(w.address, 14, 8));
        if (!act) return;
        if (act === 'balance') {
          setToast(`Querying live ${w.chain} balance...`); draw();
          const bal = await client.getWalletBalance(w.name);
          app.balances.set(w.name, bal);
          setToast(`${w.name}: ${bal.balance} ${bal.unit}`, 'ok');
          draw();
        } else if (act === 'tokens') {
          let list = [];
          if (!w.chain.startsWith('sol')) {
            const raw = await askTextInput(`ERC-20 Tokens (${w.name})`, 'Token contract address(es)', { hint: 'Comma-separated 0x... ERC-20 contracts (e.g. USDC)' });
            if (!raw) return;
            list = raw.split(',').map((s) => s.trim()).filter(Boolean);
          }
          setToast(`Querying ${w.chain} tokens...`); draw();
          const tRes = await client.getWalletTokens(w.name, list);
          app.tokens.set(w.name, tRes.tokens || []);
          setToast(`Found ${(tRes.tokens || []).length} token entries`, 'ok');
          draw();
        } else if (act === 'send') {
          await doSendFromWallet(w);
        } else if (act === 'circle_call') {
          await doCallCircleFromWallet(w);
        } else if (act === 'sign') {
          await doSignWithWallet(w);
        } else if (act === 'archive' && !w.is_primary) {
          const ok = await confirmChoice(`Archive wallet "${w.name}"?`, 'Hides it from active wallet list.', 'Archive Wallet', true);
          if (!ok) return;
          const cur = await client.getSecret(w.name, { callerRole: 'owner' });
          if (cur) await client.putSecret({ name: cur.name, kind: cur.kind, policy: cur.policy, value: '', chain: cur.chain, address: cur.address, rpcUrl: cur.rpc_url, archive: true, expectedRev: cur.rev });
          await refreshData(true);
          setToast(`Archived "${w.name}"`, 'ok');
          draw();
        }
        return;
      }
      const s = sel.data;
      const isRevealed = app.revealedSecret && app.revealedSecret.name === s.name;
      const act = await pickOption(`Secret: ${s.name}`, [
        { value: 'reveal', label: isRevealed ? 'Hide secret value' : 'Reveal secret value (RAM only)' },
        { value: 'update', label: 'Update value or policy' },
        { value: 'archive', label: 'Archive secret', danger: true }
      ], `Policy: ${s.policy}`);
      if (!act) return;
      if (act === 'reveal') {
        if (isRevealed) app.revealedSecret = null;
        else {
          const full = await client.getSecret(s.name, { callerRole: 'owner' });
          app.revealedSecret = { name: s.name, value: full?.value ?? '' };
        }
        draw();
      } else if (act === 'update') {
        await doNewSecret(s);
      } else if (act === 'archive') {
        const ok = await confirmChoice(`Archive secret "${s.name}"?`, 'Hides it from active secret list.', 'Archive Secret', true);
        if (!ok) return;
        const cur = await client.getSecret(s.name, { callerRole: 'owner' });
        if (cur) await client.putSecret({ name: cur.name, kind: cur.kind, policy: cur.policy, value: '', archive: true, expectedRev: cur.rev });
        app.revealedSecret = null;
        await refreshData(true);
        setToast(`Archived "${s.name}"`, 'ok');
        draw();
      }
      return;
    }

    if (app.tab === 4) {
      const p = app.proposals[app.cursor[4]];
      if (!p || p.status !== 'pending') return;
      const summary = p.kind === 'tx'
        ? (p.prepared?.op === 'circle_call'
            ? `Call ${p.prepared?.method}() on ${shortAddr(p.prepared?.to, 10, 6)} via ${p.wallet} (${p.chain})`
            : `${p.prepared?.amount || ''} ${p.prepared?.unit || ''} -> ${p.prepared?.to || ''} on ${p.chain} (Est. fee: ${p.prepared?.estimated_fee || '?'})`)
        : `Sign message "${clipStr(p.message, 48)}" with ${p.wallet} (${p.chain})`;
      const decision = await pickOption(`Proposal #${p.id} from ${p.agent}`, [
        { value: 'approve', label: '✓ Approve, Sign in RAM & Broadcast', hint: 'Executes immediately' },
        { value: 'reject', label: '✗ Reject Request', hint: 'Cancels without signing', danger: true }
      ], summary);
      if (decision === 'approve') {
        setToast(`Signing & executing proposal #${p.id}...`); draw();
        const res = await sessionCall('wallet_approve', { id: p.id });
        await refreshData(true);
        const msg = `Executed #${p.id}: ${res.proposal?.result?.tx_hash || res.proposal?.result?.signature || res.proposal?.result?.signature_b58 || 'ok'}`;
        pushFeed('ok', msg);
        setToast(msg, 'ok');
        draw();
      } else if (decision === 'reject') {
        await sessionCall('wallet_reject', { id: p.id, reason: 'rejected in TUI' });
        await refreshData(true);
        const msg = `Rejected proposal #${p.id}`;
        pushFeed('warn', msg);
        setToast(msg, 'warn');
        draw();
      }
      return;
    }

    if (app.tab === 5) {
      await doAgentAction(AGENT_IDS[app.cursor[5]]);
    }
  };

  const handleAction = async (fn, label = 'Working...') => {
    if (app.busy) return;
    app.busy = true;
    app.busyLabel = label;
    draw();
    try {
      await fn();
    } catch (err) {
      const errMsg = err.message || String(err);
      if (app.tab === 0) pushFeed('err', errMsg);
      setToast(errMsg, 'err');
      draw();
    } finally {
      app.busy = false;
      app.busyLabel = '';
      draw();
    }
  };

  let resolveExit;
  const donePromise = new Promise((r) => { resolveExit = r; });

  const shutdown = async (lockDaemon = false) => {
    if (app.exiting) return;
    app.exiting = true;
    clearInterval(pollTimer);
    clearInterval(spinTimer);
    stdin.removeListener('data', onKey);
    stdout.removeListener('resize', draw);
    leaveAltScreen();
    if (stdin.unref) stdin.unref();
    if (lockDaemon) {
      try { await sessionCall('lock', {}, undefined, 3000); } catch {}
      console.log(`${C.green}✓ locked local ram session daemon and exited octra cli.${C.reset}`);
    }
    resolveExit();
  };

  const refreshSelectionAsync = () => {
    draw();
    loadSelectedDetails().then(() => {
      if (!app.inModal && !app.exiting) draw();
    }).catch(() => {});
  };

  const handlePromptKey = (key) => {
    if (key === '\u0003') { shutdown(false); return; }
    if (app.busy) return;

    const slashMatches = getSlashMatches();

    if (key === '\t') {
      if (slashMatches.length) {
        const picked = slashMatches[app.slashIdx] || slashMatches[0];
        app.input = picked.cmd;
        app.inputPos = [...app.input].length;
        app.slashIdx = 0;
        draw();
        return;
      }
      app.tab = (app.tab + 1) % TABS.length;
      app.scroll = 0;
      app.revealedSecret = null;
      refreshSelectionAsync();
      return;
    }
    if (key === '\x1b[Z') {
      app.tab = (app.tab - 1 + TABS.length) % TABS.length;
      app.scroll = 0;
      app.revealedSecret = null;
      refreshSelectionAsync();
      return;
    }
    if (key === '\r' || key === '\n') {
      if (slashMatches.length && app.input !== slashMatches[app.slashIdx]?.cmd) {
        const chosen = slashMatches[app.slashIdx]?.cmd || app.input;
        handleAction(() => submitPrompt(chosen), `Running ${chosen}...`);
        return;
      }
      const toSend = app.input;
      if (toSend.trim()) handleAction(() => submitPrompt(toSend), 'Running prompt...');
      return;
    }
    if (key === '\x1b') {
      if (app.input) {
        app.input = '';
        app.inputPos = 0;
        app.slashIdx = 0;
      } else {
        app.feedScroll = 0;
      }
      draw();
      return;
    }
    if (key === '\x1b[A') {
      if (slashMatches.length) {
        app.slashIdx = (app.slashIdx - 1 + slashMatches.length) % slashMatches.length;
        draw();
        return;
      }
      if (app.history.length) {
        if (app.histIdx < 0) app.histIdx = app.history.length - 1;
        else if (app.histIdx > 0) app.histIdx -= 1;
        app.input = app.history[app.histIdx];
        app.inputPos = [...app.input].length;
        draw();
      }
      return;
    }
    if (key === '\x1b[B') {
      if (slashMatches.length) {
        app.slashIdx = (app.slashIdx + 1) % slashMatches.length;
        draw();
        return;
      }
      if (app.histIdx >= 0) {
        if (app.histIdx < app.history.length - 1) {
          app.histIdx += 1;
          app.input = app.history[app.histIdx];
        } else {
          app.histIdx = -1;
          app.input = '';
        }
        app.inputPos = [...app.input].length;
        draw();
      }
      return;
    }
    if (key === '\x1b[D') {
      if (!app.input) {
        app.tab = (app.tab - 1 + TABS.length) % TABS.length;
        refreshSelectionAsync();
        return;
      }
      app.inputPos = Math.max(0, app.inputPos - 1);
      draw();
      return;
    }
    if (key === '\x1b[C') {
      if (!app.input) {
        app.tab = (app.tab + 1) % TABS.length;
        refreshSelectionAsync();
        return;
      }
      app.inputPos = Math.min([...app.input].length, app.inputPos + 1);
      draw();
      return;
    }
    if (key === '\x1b[5~') { app.feedScroll += 6; draw(); return; }
    if (key === '\x1b[6~') { app.feedScroll = Math.max(0, app.feedScroll - 6); draw(); return; }
    if (key === '\u0001' || key === '\x1b[H') { app.inputPos = 0; draw(); return; }
    if (key === '\u0005' || key === '\x1b[F') { app.inputPos = [...app.input].length; draw(); return; }
    if (key === '\u0015') { app.input = ''; app.inputPos = 0; app.slashIdx = 0; draw(); return; }
    if (key === '\u0017') {
      const chars = [...app.input];
      let cut = app.inputPos;
      while (cut > 0 && chars[cut - 1] === ' ') cut--;
      while (cut > 0 && chars[cut - 1] !== ' ') cut--;
      chars.splice(cut, app.inputPos - cut);
      app.input = chars.join('');
      app.inputPos = cut;
      draw();
      return;
    }
    if (key === '\u007f' || key === '\b') {
      if (app.inputPos > 0) {
        const chars = [...app.input];
        chars.splice(app.inputPos - 1, 1);
        app.input = chars.join('');
        app.inputPos -= 1;
        app.slashIdx = 0;
        draw();
      }
      return;
    }
    if (key === '\x1b[3~') {
      const chars = [...app.input];
      if (app.inputPos < chars.length) {
        chars.splice(app.inputPos, 1);
        app.input = chars.join('');
        app.slashIdx = 0;
        draw();
      }
      return;
    }
    if (key.length === 1 && key >= ' ') {
      const chars = [...app.input];
      chars.splice(app.inputPos, 0, key);
      app.input = chars.join('');
      app.inputPos += 1;
      app.slashIdx = 0;
      app.toast = '';
      draw();
    }
  };

  const handleBrowseKey = (key) => {
    if (key === '\u0003' || key === 'q') { shutdown(false); return; }
    if (key === 'L') { shutdown(true); return; }
    if (key === '\x1b') { app.tab = 0; draw(); return; }
    if (key === '/') {
      app.tab = 0;
      app.input = '/';
      app.inputPos = 1;
      app.slashIdx = 0;
      draw();
      return;
    }
    if (key >= '1' && key <= '6') {
      app.tab = Number(key) - 1;
      app.scroll = 0;
      app.revealedSecret = null;
      refreshSelectionAsync();
      return;
    }
    if (key === '\t' || key === '\x1b[C') {
      app.tab = (app.tab + 1) % TABS.length;
      app.scroll = 0;
      app.revealedSecret = null;
      refreshSelectionAsync();
      return;
    }
    if (key === '\x1b[Z' || key === '\x1b[D') {
      app.tab = (app.tab - 1 + TABS.length) % TABS.length;
      app.scroll = 0;
      app.revealedSecret = null;
      refreshSelectionAsync();
      return;
    }
    if (key === '\x1b[A') {
      const len = listLengthForTab(app.tab);
      if (len > 0) {
        app.cursor[app.tab] = (app.cursor[app.tab] - 1 + len) % len;
        app.scroll = 0;
        app.revealedSecret = null;
        refreshSelectionAsync();
      }
      return;
    }
    if (key === '\x1b[B') {
      const len = listLengthForTab(app.tab);
      if (len > 0) {
        app.cursor[app.tab] = (app.cursor[app.tab] + 1) % len;
        app.scroll = 0;
        app.revealedSecret = null;
        refreshSelectionAsync();
      }
      return;
    }
    if (key === '\r' || key === '\n') { handleAction(handleEnterBrowse); return; }
    if (key === ']' || key === '\x1b[6~' || key === 'j') { app.scroll += 4; draw(); return; }
    if (key === '[' || key === '\x1b[5~' || key === 'k') { app.scroll = Math.max(0, app.scroll - 4); draw(); return; }
    if (key === 'r') { handleAction(() => refreshData(false, true), 'Syncing...'); return; }
  };

  const onKey = (buf) => {
    for (const k of splitKeyEvents(buf.toString('utf8'))) {
      if (app.inModal || app.exiting) break;
      if (app.tab === 0) handlePromptKey(k);
      else handleBrowseKey(k);
    }
  };

  const pollTimer = setInterval(pollSessionOnly, 2500);
  if (pollTimer.unref) pollTimer.unref();
  const spinTimer = setInterval(() => {
    if (app.busy && !app.inModal && !app.exiting) {
      app.spinIdx = (app.spinIdx + 1) % SPINNER_FRAMES.length;
      draw();
    }
  }, 85);
  if (spinTimer.unref) spinTimer.unref();

  enterAltScreen();
  stdout.on('resize', draw);
  stdin.on('data', onKey);
  draw();
  await refreshData(false);
  await donePromise;
}

export async function startInteractiveShell({ client, cloudCliPath, forceRepl = false }) {
  if (forceRepl || !process.stdin.isTTY || !process.stdout.isTTY) {
    await runClassicRepl({ client, cloudCliPath });
    return;
  }
  await runFullScreenTui({ client, cloudCliPath });
}
