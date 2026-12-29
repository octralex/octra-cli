import readline from 'node:readline';
import { AGENT_IDS, connectAgent, inspectAllAgents, launchAgent, unwireAgentIntegration } from './agents.mjs';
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
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
  white: '\x1b[37m',
  bgCyan: '\x1b[46m\x1b[30m',
  bgYellow: '\x1b[43m\x1b[30m',
  bgGreen: '\x1b[42m\x1b[30m',
  bgRed: '\x1b[41m\x1b[37m'
};

const BOOL_FLAGS = new Set([
  'all', 'pin', 'claim', 'print', 'login', 'skip-login', 'raw', 'force',
  'watch-only', 'yes', 'json', 'devnet', 'mainnet', 'archive'
]);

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

export function promptPassword(label = 'Cloud password: ') {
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
        stdout.write('*');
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
    return `${icon} ${C.bold}${s.id}${C.reset}${C.dim}(${state})${C.reset}`;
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
  const netTag = client.rpcUrl.includes('devnet') ? 'DEVNET' : (client.rpcUrl.includes('octra.network') ? 'MAINNET' : 'CUSTOM');

  console.log('');
  console.log(`${C.cyan}${C.bold}=== OCTRACLOUD (${netTag}) ===${C.reset}`);
  console.log(`Cloud     : ${C.bold}${st.info?.name || 'Private Agent Cloud'}${C.reset} ${C.dim}(${st.info?.description || ''})${C.reset}`);
  console.log(`Circle    : ${C.cyan}${st.circle_id}${C.reset}  ${C.dim}v=${st.meta.version}  key_epoch=${st.meta.key_epoch}  kv=${st.meta.kv_entries} entries / ${st.meta.kv_bytes} B${C.reset}`);
  console.log(`Identity  : ${C.bold}${st.handle || 'member'}${C.reset} ${C.dim}(${st.address})${C.reset}  Balance: ${st.balance ?? '?'} OCT`);
  console.log(`Session   : ${sess ? `${C.green}daemon unlocked (${sess.ttl_remaining_sec}s TTL)${C.reset}` : `${C.yellow}in-memory shell session${C.reset}`}`);
  console.log(`Subs      : ${renderSubsBar(subs)}`);
  console.log(`Vault     : ${C.bold}${ctxList.contexts.length}${C.reset} contexts  |  ${C.bold}${openCnt}${C.reset} open handoffs (${claimedCnt} claimed)  |  ${C.bold}${secretCnt}${C.reset} secrets  |  ${C.bold}${walletCnt}${C.reset} wallets`);
  console.log(`${C.dim}Type "help" for commands, "run claude|codex|kimi|agy" to work agentically, "secret ls" or "wallet ls".${C.reset}`);
  console.log('');
}

function printShellHelp() {
  console.log(`
${C.bold}Octra Cloud Terminal Commands:${C.reset}
  dashboard | status                                  Refresh cloud overview
  subs | connect [agent|all] | disconnect [agent|all] Manage claude, codex, kimi & agy integrations
  ctx ls | ctx show <slot> | ctx put <slot> --body "..." [--title "..."] [--pin] | ctx rm <slot>
  handoff ls | show <hid> | new --to <agent> --title "..." [--summary "..."] [--ctx <slot>]
  handoff claim <hid> | note <hid> <msg...> | done <hid> [summary...] | release <hid>
  secret ls | secret set <name> [--policy owner-only|env-only|agent-readable] | secret get <name> | secret rm <name>
  wallet ls | wallet new <name> --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet>
  wallet import <name> --chain <chain> [--key "..."] | wallet add <name> --chain <chain> --address <addr>
  wallet balance <name> | wallet tokens <name> [--tokens 0x...,] | wallet proposals | wallet approve|reject <id>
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
      if (!res.wallets.length) return '(no external wallets)';
      return res.wallets.map((w) => `#${w.sid} [${w.chain}${w.has_signer ? ':SIGNER' : ':WATCH'}] ${w.name} ${w.address}`).join('\n');
    }
    if (sub === 'new') {
      const name = pos[1];
      const chain = opts.chain || 'evm';
      if (!name) throw new Error('usage: wallet new <name> --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet>');
      const res = await client.createWallet({ name, chain, description: opts.desc || '', rpcUrl: opts.rpc || '', overwrite: Boolean(opts.force) });
      return `created ${res.chain} wallet "${res.name}": ${res.address}`;
    }
    if (sub === 'import') {
      const name = pos[1];
      if (!name || !opts.chain) throw new Error('usage: wallet import <name> --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet> [--key "..."]');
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
      const b = await client.getWalletBalance(pos[1]);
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
    const p1 = await askSecret('New cloud password (12+ chars): ');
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
    prompt: `${C.cyan}octracloud${C.reset}${C.dim}(ep${client.keyEpoch})${C.reset}> `
  });
  let closed = false;
  rl.on('close', () => { closed = true; });
  const safePrompt = () => {
    if (!closed) {
      rl.setPrompt(`${C.cyan}octracloud${C.reset}${C.dim}(ep${client.keyEpoch})${C.reset}> `);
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

async function runFullScreenTui({ client, cloudCliPath }) {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const TABS = ['Overview', 'Memory', 'Handoffs', 'Wallets & Secrets', 'Approvals', 'Agents'];

  const app = {
    tab: 0,
    cursor: [0, 0, 0, 0, 0, 0],
    scroll: 0,
    status: null,
    contexts: [],
    handoffs: [],
    handoffCache: new Map(),
    rawCtxCache: new Map(),
    showRawCipher: false,
    wallets: [],
    secrets: [],
    balances: new Map(),
    tokens: new Map(),
    revealedSecret: null,
    proposals: [],
    subs: [],
    sess: null,
    toast: `${C.green}✓${C.reset} Ready. Use 1-6 or ←/→ for tabs, ↑/↓ to select, : for commands, q to quit.`,
    busy: false,
    inModal: false,
    exiting: false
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
    stdout.write('\x1b[?25h\x1b[?1049l');
  };

  const setToast = (text, kind = 'info') => {
    const icon = kind === 'ok' ? `${C.green}✓${C.reset}` : (kind === 'err' ? `${C.red}✗${C.reset}` : (kind === 'warn' ? `${C.yellow}!${C.reset}` : `${C.cyan}◈${C.reset}`));
    app.toast = `${icon} ${text}`;
  };

  const refreshData = async (silent = false) => {
    if (!silent) { setToast('Syncing encrypted Circle state...', 'info'); draw(); }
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
      app.wallets = walRes.wallets || [];
      app.secrets = (secRes.secrets || []).filter((s) => s.kind !== 'wallet');
      app.subs = inspectAllAgents();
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
      if (!silent) setToast(`Synced epoch ${st.meta?.epoch ?? '?'} (kv ${st.meta?.kv_entries ?? 0} entries, ${st.balance ?? '?'} OCT)`, 'ok');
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
        setToast(`New cross-chain approval request (#${app.proposals[0]?.id}) from ${app.proposals[0]?.agent}! Press 5 to review.`, 'warn');
      }
      if (nextPending !== prevPending || app.tab === 4) draw();
    } catch {}
  };

  const vaultItems = () => [
    ...app.wallets.map((w) => ({ itemKind: 'wallet', data: w })),
    ...app.secrets.map((s) => ({ itemKind: 'secret', data: s }))
  ];

  const listLengthForTab = (t) => {
    if (t === 1) return app.contexts.length;
    if (t === 2) return app.handoffs.length;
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

  const loadSelectedDetails = async () => {
    if (app.tab === 1 && app.contexts[app.cursor[1]] && app.showRawCipher) {
      const c = app.contexts[app.cursor[1]];
      if (!app.rawCtxCache.has(c.cid)) {
        try {
          const raw = await client.getRawContext(c.cid);
          if (raw) app.rawCtxCache.set(c.cid, raw);
        } catch {}
      }
    }
    if (app.tab === 2 && app.handoffs[app.cursor[2]]) {
      const h = app.handoffs[app.cursor[2]];
      if (!app.handoffCache.has(h.hid)) {
        try {
          const full = await client.getHandoff(h.hid, true);
          if (full) app.handoffCache.set(h.hid, full);
        } catch {}
      }
    }
  };

  const buildSplit = (leftLines, rightLines, width, height) => {
    const leftW = Math.max(26, Math.min(44, Math.floor(width * 0.37)));
    const rightW = Math.max(24, width - leftW - 3);
    const out = [];
    for (let r = 0; r < height; r++) {
      const l = leftLines[r] ?? '';
      const ri = rightLines[r] ?? '';
      const lPad = padRight(l, leftW);
      out.push(` ${lPad} ${C.dim}│${C.reset} ${ri}`);
    }
    return out;
  };

  const renderOverview = (W, H) => {
    const st = app.status;
    const openH = app.handoffs.filter((h) => h.status === 'open' || (h.status === 'claimed' && h.lease_expired));
    const claimedH = app.handoffs.filter((h) => h.status === 'claimed' && !h.lease_expired);
    const pendingP = app.proposals.filter((p) => p.status === 'pending');

    const left = [
      `${C.cyan}${C.bold}WORKSPACE STATE${C.reset}`,
      `${C.dim}${'─'.repeat(32)}${C.reset}`,
      `Cloud    : ${C.bold}${clipStr(st?.info?.name || 'Private Agent Cloud', 24)}${C.reset}`,
      `Circle   : ${C.cyan}${shortAddr(st?.circle_id || client.circleId, 14, 8)}${C.reset}`,
      `Program  : ${st?.meta?.version || 'octracloud-wasm/1.2'}`,
      `Epoch    : ${C.bold}ep${st?.meta?.key_epoch ?? client.keyEpoch}${C.reset}  write_seq=${st?.meta?.write_seq ?? 0}`,
      `KV Usage : ${st?.meta?.kv_entries ?? 0} entries / ${st?.meta?.kv_bytes ?? 0} B`,
      `Wallet   : ${C.green}${st?.balance ?? '?'} OCT${C.reset}`,
      `Crypto   : ${C.green}E2E3 AES-256-GCM + HKDF${C.reset}`,
      '',
      `${C.cyan}${C.bold}QUICK ACTIONS${C.reset}`,
      `${C.dim}${'─'.repeat(32)}${C.reset}`,
      `  ${C.bold}n${C.reset}  New encrypted memory note`,
      `  ${C.bold}h${C.reset}  New cross-agent handoff`,
      `  ${C.bold}i${C.reset}  Import ETH / Solana wallet`,
      `  ${C.bold}g${C.reset}  Generate ETH / Solana wallet`,
      `  ${C.bold}l${C.reset}  Launch Claude / Codex / AGY`,
      `  ${C.bold}:${C.reset}  Run command line`
    ];

    const right = [];
    if (pendingP.length > 0) {
      right.push(`${C.bgYellow}${C.bold} ! ${pendingP.length} PENDING CROSS-CHAIN APPROVAL${pendingP.length > 1 ? 'S' : ''}: PRESS 5 TO REVIEW ${C.reset}`);
      right.push('');
    }
    right.push(`${C.cyan}${C.bold}ACTIVE HANDOFFS${C.reset}  ${C.dim}(${openH.length} open · ${claimedH.length} claimed · ${app.handoffs.length} total)${C.reset}`);
    right.push(`${C.dim}${'─'.repeat(42)}${C.reset}`);
    const activeH = app.handoffs.filter((h) => h.status === 'open' || h.status === 'claimed').slice(0, 5);
    if (!activeH.length) {
      right.push(`${C.dim}  No open handoffs. Press "h" to create one.${C.reset}`);
    } else {
      for (const h of activeH) {
        const badge = h.status === 'claimed' ? `${C.yellow}CLMD${C.reset}` : `${C.green}OPEN${C.reset}`;
        right.push(`  #${h.hid} ${badge} ${C.dim}${h.from_agent || '?'}→${h.to_agent}${C.reset} ${clipStr(h.title, 36)}`);
      }
    }
    right.push('');
    right.push(`${C.cyan}${C.bold}MULTI-CHAIN WALLETS${C.reset}  ${C.dim}(${app.wallets.length} wallets · ${app.secrets.length} secrets)${C.reset}`);
    right.push(`${C.dim}${'─'.repeat(42)}${C.reset}`);
    if (!app.wallets.length) {
      right.push(`${C.dim}  No external wallets yet. Press "i" to import ETH/SOL or "g" to generate.${C.reset}`);
    } else {
      for (const w of app.wallets.slice(0, 6)) {
        const mode = w.has_signer ? `${C.green}KEY${C.reset}` : `${C.dim}EYE${C.reset}`;
        const bal = app.balances.get(w.name);
        const balStr = bal ? ` ${C.bold}${bal.balance} ${bal.unit}${C.reset}` : '';
        right.push(`  ${mode} ${C.cyan}${w.chain.padEnd(7)}${C.reset} ${clipStr(w.name, 14).padEnd(14)} ${C.dim}${shortAddr(w.address, 8, 6)}${C.reset}${balStr}`);
      }
    }
    right.push('');
    right.push(`${C.cyan}${C.bold}CONNECTED AGENT SUBSCRIPTIONS${C.reset}`);
    right.push(`${C.dim}${'─'.repeat(42)}${C.reset}`);
    for (const s of app.subs) {
      const dot = s.authenticated ? (s.wired ? `${C.green}● READY${C.reset}` : `${C.yellow}◐ AUTH ${C.reset}`) : `${C.red}○ OFF  ${C.reset}`;
      right.push(`  ${dot}  ${C.bold}${s.id.padEnd(7)}${C.reset} ${C.dim}${clipStr(s.detail, 34)}${C.reset}`);
    }

    return buildSplit(left, right, W, H);
  };

  const renderMemory = (W, H) => {
    const leftW = Math.max(26, Math.min(44, Math.floor(W * 0.37)));
    const rightW = Math.max(24, W - leftW - 4);
    const left = [`${C.cyan}${C.bold}MEMORY SLOTS (${app.contexts.length})${C.reset}`, `${C.dim}${'─'.repeat(leftW - 1)}${C.reset}`];
    if (!app.contexts.length) {
      left.push(`${C.dim}  (empty) Press "n" to create${C.reset}`);
    } else {
      const maxRows = H - 2;
      const start = Math.max(0, app.cursor[1] - maxRows + 2);
      for (let i = start; i < Math.min(app.contexts.length, start + maxRows); i++) {
        const c = app.contexts[i];
        const sel = i === app.cursor[1];
        const star = c.pinned ? '★' : ' ';
        const label = clipStr(`${star} ${c.slot || '#' + c.cid}`, leftW - 8);
        const rev = `r${c.rev}`;
        if (sel) left.push(`${C.bgCyan}${C.bold} ▸ ${padRight(label, leftW - 8)} ${rev.padStart(3)} ${C.reset}`);
        else left.push(`   ${c.pinned ? C.yellow : ''}${padRight(label, leftW - 8)}${C.reset} ${C.dim}${rev.padStart(3)}${C.reset}`);
      }
    }

    const right = [];
    const cur = app.contexts[app.cursor[1]];
    if (!cur) {
      right.push(`${C.dim}Select a memory slot or press "n" to create one.${C.reset}`);
    } else if (cur.locked) {
      right.push(`${C.red}Locked record #${cur.cid}: ${cur.error}${C.reset}`);
    } else if (app.showRawCipher) {
      const raw = app.rawCtxCache.get(cur.cid);
      right.push(`${C.yellow}${C.bold}ONCHAIN RAW CIPHERTEXT VIEW${C.reset}  ${C.dim}(press "c" for decrypted)${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW - 1)}${C.reset}`);
      right.push(`Blinded slot_tag : ${C.cyan}${cur.slot_tag}${C.reset}`);
      right.push(`CID / Revision   : #${cur.cid} / rev ${cur.rev} (ep${cur.key_epoch})`);
      right.push(`Plaintext SHA256 : ${cur.sha256}`);
      right.push('');
      const payload = raw?.payload || '(fetching raw ciphertext...)';
      for (const ln of wrapText(payload, rightW - 1).slice(app.scroll, app.scroll + H - 7)) {
        right.push(`${C.dim}${ln}${C.reset}`);
      }
    } else {
      right.push(`${C.bold}${clipStr(cur.title || cur.slot, rightW - 2)}${C.reset}`);
      right.push(`${C.cyan}${cur.slot}${C.reset}  ${C.dim}cid=#${cur.cid} rev=${cur.rev} ep=${cur.key_epoch} by=${cur.agent || shortAddr(cur.last_editor, 6, 4)}${C.reset}`);
      if (cur.tags?.length) right.push(`${C.dim}tags: ${cur.tags.join(', ')}${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW - 1)}${C.reset}`);
      const bodyLines = wrapText(cur.body || '(empty)', rightW - 1);
      const maxBody = Math.max(4, H - right.length);
      for (const ln of bodyLines.slice(app.scroll, app.scroll + maxBody)) {
        right.push(ln);
      }
    }
    return buildSplit(left, right, W, H);
  };

  const renderHandoffs = (W, H) => {
    const leftW = Math.max(26, Math.min(44, Math.floor(W * 0.37)));
    const rightW = Math.max(24, W - leftW - 4);
    const left = [`${C.cyan}${C.bold}HANDOFFS (${app.handoffs.length})${C.reset}`, `${C.dim}${'─'.repeat(leftW - 1)}${C.reset}`];
    if (!app.handoffs.length) {
      left.push(`${C.dim}  (none) Press "n" to create${C.reset}`);
    } else {
      const maxRows = H - 2;
      const start = Math.max(0, app.cursor[2] - maxRows + 2);
      for (let i = start; i < Math.min(app.handoffs.length, start + maxRows); i++) {
        const h = app.handoffs[i];
        const sel = i === app.cursor[2];
        const stTag = h.status === 'open' ? 'OPEN' : (h.status === 'claimed' ? 'CLMD' : (h.status === 'done' ? 'DONE' : 'CANC'));
        const stCol = h.status === 'open' ? C.green : (h.status === 'claimed' ? C.yellow : C.dim);
        const title = clipStr(`#${h.hid} ${h.title}`, leftW - 10);
        if (sel) left.push(`${C.bgCyan}${C.bold} ▸ ${padRight(title, leftW - 10)} ${stTag} ${C.reset}`);
        else left.push(`   ${padRight(title, leftW - 10)} ${stCol}${stTag}${C.reset}`);
      }
    }

    const right = [];
    const base = app.handoffs[app.cursor[2]];
    const cur = base ? (app.handoffCache.get(base.hid) || base) : null;
    if (!cur) {
      right.push(`${C.dim}Select a handoff or press "n" to create one for Claude, Codex, Kimi, or AGY.${C.reset}`);
    } else {
      const stCol = cur.status === 'open' ? C.bgGreen : (cur.status === 'claimed' ? C.bgYellow : C.dim);
      right.push(`${stCol} ${cur.status.toUpperCase()} ${C.reset}  ${C.bold}#${cur.hid} ${clipStr(cur.title, rightW - 14)}${C.reset}`);
      right.push(`${C.dim}Route: ${cur.from_agent || '?'} → ${cur.to_agent}  |  Priority: ${cur.priority}  |  Lease: ${cur.lease_until || 'none'}${cur.lease_expired ? ' (expired)' : ''}${C.reset}`);
      if (cur.ctx_slots?.length) right.push(`${C.cyan}Linked slots: ${cur.ctx_slots.join(', ')}${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW - 1)}${C.reset}`);
      const detail = [];
      if (cur.summary) { detail.push(`${C.bold}Summary:${C.reset}`); detail.push(...wrapText(cur.summary, rightW - 1)); detail.push(''); }
      if (cur.body) { detail.push(`${C.bold}Details:${C.reset}`); detail.push(...wrapText(cur.body, rightW - 1)); detail.push(''); }
      if (cur.result && !cur.result.locked) {
        detail.push(`${C.green}${C.bold}Result (by ${cur.result.agent || '?'}):${C.reset}`);
        detail.push(...wrapText(cur.result.summary || cur.result.body || '(completed)', rightW - 1));
        detail.push('');
      }
      const tl = cur.timeline || [];
      detail.push(`${C.cyan}${C.bold}Timeline (${tl.length} checkpoints):${C.reset}`);
      if (!tl.length) detail.push(`${C.dim}  (no checkpoints yet, press "m" to add one)${C.reset}`);
      for (const n of tl) {
        detail.push(`  ${C.dim}[#${n.seq} ${n.agent || shortAddr(n.author, 6, 4)} @ ep ${n.created}]${C.reset} ${clipStr(n.body, rightW - 22)}`);
      }
      const maxD = Math.max(4, H - right.length);
      for (const ln of detail.slice(app.scroll, app.scroll + maxD)) right.push(ln);
    }
    return buildSplit(left, right, W, H);
  };

  const renderVault = (W, H) => {
    const leftW = Math.max(26, Math.min(44, Math.floor(W * 0.37)));
    const rightW = Math.max(24, W - leftW - 4);
    const items = vaultItems();
    const left = [`${C.cyan}${C.bold}WALLETS (${app.wallets.length}) & SECRETS (${app.secrets.length})${C.reset}`, `${C.dim}${'─'.repeat(leftW - 1)}${C.reset}`];
    if (!items.length) {
      left.push(`${C.dim}  Empty. "i" import ETH/SOL, "g" generate, "n" secret${C.reset}`);
    } else {
      const maxRows = H - 2;
      const start = Math.max(0, app.cursor[3] - maxRows + 2);
      for (let i = start; i < Math.min(items.length, start + maxRows); i++) {
        const it = items[i];
        const sel = i === app.cursor[3];
        if (it.itemKind === 'wallet') {
          const w = it.data;
          const tag = `${w.has_signer === false ? '👁' : '🔑'} ${w.chain}`;
          const label = clipStr(`${tag} ${w.name}`, leftW - 4);
          if (sel) left.push(`${C.bgCyan}${C.bold} ▸ ${padRight(label, leftW - 4)} ${C.reset}`);
          else left.push(`   ${padRight(label, leftW - 4)}`);
        } else {
          const s = it.data;
          const label = clipStr(`🔒 ${s.name}`, leftW - 11);
          const pol = s.policy === 'agent-readable' ? 'AGNT' : (s.policy === 'env-only' ? 'ENV ' : 'OWNR');
          if (sel) left.push(`${C.bgCyan}${C.bold} ▸ ${padRight(label, leftW - 11)} ${pol} ${C.reset}`);
          else left.push(`   ${padRight(label, leftW - 11)} ${C.dim}${pol}${C.reset}`);
        }
      }
    }

    const right = [];
    const selected = items[app.cursor[3]];
    if (!selected) {
      right.push(`${C.bold}Encrypted HKDF Vault${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW - 1)}${C.reset}`);
      right.push('  Press "i" to import an existing Ethereum / Base / Arbitrum / Solana key');
      right.push('  Press "g" to generate a fresh EVM, Solana, or Octra wallet');
      right.push('  Press "w" to add a watch-only address');
      right.push('  Press "n" to store an encrypted API key or secret');
    } else if (selected.itemKind === 'wallet') {
      const w = selected.data;
      const bal = app.balances.get(w.name);
      const toks = app.tokens.get(w.name);
      right.push(`${C.bold}${w.name}${C.reset}  ${C.bgCyan} ${w.chain.toUpperCase()} ${C.reset}  ${w.has_signer === false ? `${C.dim}👁 WATCH-ONLY${C.reset}` : `${C.green}🔑 SIGNER${C.reset}`}`);
      right.push(`${C.dim}${'─'.repeat(rightW - 1)}${C.reset}`);
      right.push(`Address  : ${C.cyan}${w.address}${C.reset}`);
      right.push(`RPC URL  : ${C.dim}${clipStr(w.rpc_url, rightW - 13)}${C.reset}`);
      right.push(`Policy   : ${w.policy} (private key never exposed to agents)`);
      if (w.description) right.push(`Note     : ${clipStr(w.description, rightW - 13)}`);
      right.push('');
      if (bal) {
        right.push(`Balance  : ${C.green}${C.bold}${bal.balance} ${bal.unit}${C.reset} ${C.dim}(raw ${bal.balance_raw})${C.reset}`);
      } else {
        right.push(`Balance  : ${C.dim}(press "b" to query live ${w.chain} RPC)${C.reset}`);
      }
      if (toks) {
        right.push('');
        right.push(`${C.cyan}${C.bold}Tokens (${toks.length}):${C.reset}`);
        if (!toks.length) right.push(`${C.dim}  (no non-zero token accounts found)${C.reset}`);
        for (const t of toks.slice(0, 8)) {
          right.push(`  ${C.bold}${t.amount}${C.reset}  ${t.symbol || shortAddr(t.mint || t.contract, 10, 6)}`);
        }
      }
      right.push('');
      right.push(`${C.dim}Actions: [b] Live Balance  [t] Tokens  [s] Send / Contract Call  [m] Sign Msg  [d] Archive${C.reset}`);
    } else {
      const s = selected.data;
      const revealed = app.revealedSecret && app.revealedSecret.name === s.name ? app.revealedSecret.value : null;
      right.push(`${C.bold}${s.name}${C.reset}  ${C.dim}[${s.kind} · ${s.policy}]${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW - 1)}${C.reset}`);
      right.push(`SID / Rev: #${s.sid} / rev ${s.rev}`);
      if (s.description) right.push(`Note     : ${clipStr(s.description, rightW - 13)}`);
      if (s.tags?.length) right.push(`Tags     : ${s.tags.join(', ')}`);
      right.push('');
      if (revealed !== null) {
        right.push(`${C.yellow}Value (RAM only, press "v" to hide):${C.reset}`);
        for (const ln of wrapText(revealed, rightW - 1).slice(0, 10)) right.push(`  ${C.green}${ln}${C.reset}`);
      } else {
        right.push(`Value    : ${C.dim}••••••••••••••••••••  (press "v" to reveal)${C.reset}`);
      }
    }
    return buildSplit(left, right, W, H);
  };

  const renderApprovals = (W, H) => {
    const leftW = Math.max(26, Math.min(44, Math.floor(W * 0.37)));
    const rightW = Math.max(24, W - leftW - 4);
    const pendingCnt = app.proposals.filter((p) => p.status === 'pending').length;
    const left = [`${C.yellow}${C.bold}APPROVAL QUEUE (${pendingCnt} pending)${C.reset}`, `${C.dim}${'─'.repeat(leftW - 1)}${C.reset}`];
    if (!app.proposals.length) {
      left.push(`${C.dim}  No proposals yet.${C.reset}`);
      left.push(`${C.dim}  Ask Claude/Codex/AGY to${C.reset}`);
      left.push(`${C.dim}  propose an ETH or SOL tx!${C.reset}`);
    } else {
      const maxRows = H - 2;
      const start = Math.max(0, app.cursor[4] - maxRows + 2);
      for (let i = start; i < Math.min(app.proposals.length, start + maxRows); i++) {
        const p = app.proposals[i];
        const sel = i === app.cursor[4];
        const tag = p.status === 'pending' ? 'PEND' : (p.status === 'executed' ? 'EXEC' : (p.status === 'rejected' ? 'REJ ' : 'FAIL'));
        const col = p.status === 'pending' ? C.yellow : (p.status === 'executed' ? C.green : C.red);
        const label = clipStr(`#${p.id} ${p.wallet} (${p.chain})`, leftW - 10);
        if (sel) left.push(`${C.bgYellow}${C.bold} ▸ ${padRight(label, leftW - 10)} ${tag} ${C.reset}`);
        else left.push(`   ${padRight(label, leftW - 10)} ${col}${tag}${C.reset}`);
      }
    }

    const right = [];
    const p = app.proposals[app.cursor[4]];
    if (!p) {
      right.push(`${C.bold}Promptable Wallet Guardrails${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW - 1)}${C.reset}`);
      right.push('  Agents can read balances, tokens, and eth_call / Solana RPC freely.');
      right.push('  Any transfer, contract call, or message signature proposed via MCP');
      right.push('  is simulated first and lands here for your explicit approval.');
      right.push('  Keys stay E2E3-encrypted in your Circle and are decrypted strictly');
      right.push('  in RAM only when you press "a" to approve.');
    } else {
      const badge = p.status === 'pending' ? `${C.bgYellow} PENDING APPROVAL ${C.reset}`
        : (p.status === 'executed' ? `${C.bgGreen} EXECUTED ${C.reset}` : `${C.bgRed} ${p.status.toUpperCase()} ${C.reset}`);
      right.push(`${badge}  ${C.bold}Proposal #${p.id} (${p.kind.toUpperCase()})${C.reset}`);
      right.push(`${C.dim}${'─'.repeat(rightW - 1)}${C.reset}`);
      right.push(`Agent    : ${C.cyan}${p.agent}${C.reset}  ${C.dim}at ${p.created_at}${C.reset}`);
      if (p.reason) right.push(`Reason   : ${clipStr(p.reason, rightW - 13)}`);
      right.push(`Wallet   : ${C.bold}${p.wallet}${C.reset} (${p.chain}) ${C.dim}${shortAddr(p.address, 10, 6)}${C.reset}`);
      if (p.kind === 'tx' && p.prepared) {
        const pr = p.prepared;
        right.push(`To       : ${C.cyan}${pr.to}${C.reset}`);
        if (pr.amount) right.push(`Amount   : ${C.bold}${pr.amount} ${pr.unit}${C.reset}`);
        right.push(`Est. Fee : ${pr.estimated_fee}`);
        if (pr.data && pr.data !== '0x') right.push(`Calldata : ${C.dim}${clipStr(pr.data, rightW - 13)}${C.reset}`);
        if (pr.tx_b64) right.push(`SolanaTx : ${C.dim}${clipStr(pr.tx_b64, rightW - 13)}${C.reset}`);
        const simBadge = pr.simulation_ok ? `${C.green}✓ SIMULATION PASSED${C.reset}` : `${C.red}✗ SIMULATION FAILED${C.reset}`;
        right.push(`Dry-Run  : ${simBadge} ${C.dim}${clipStr(pr.simulation_output, rightW - 34)}${C.reset}`);
      } else if (p.kind === 'sign') {
        right.push(`Message  :`);
        for (const ln of wrapText(p.message, rightW - 4).slice(0, 6)) right.push(`  ${C.yellow}${ln}${C.reset}`);
      }
      if (p.result) {
        right.push('');
        right.push(`${C.green}${C.bold}Result:${C.reset} ${clipStr(p.result.tx_hash || p.result.signature || p.result.signature_b58 || JSON.stringify(p.result), rightW - 10)}`);
      }
      if (p.error) {
        right.push('');
        right.push(`${C.red}Error: ${clipStr(p.error, rightW - 9)}${C.reset}`);
      }
      if (p.status === 'pending') {
        right.push('');
        right.push(`${C.bold}${C.green}[a] Approve & Sign/Broadcast${C.reset}    ${C.bold}${C.red}[x] Reject${C.reset}`);
      }
    }
    return buildSplit(left, right, W, H);
  };

  const renderAgents = (W, H) => {
    const leftW = Math.max(26, Math.min(44, Math.floor(W * 0.37)));
    const rightW = Math.max(24, W - leftW - 4);
    const left = [`${C.cyan}${C.bold}AGENT SUBSCRIPTIONS${C.reset}`, `${C.dim}${'─'.repeat(leftW - 1)}${C.reset}`];
    for (let i = 0; i < AGENT_IDS.length; i++) {
      const id = AGENT_IDS[i];
      const s = app.subs.find((x) => x.id === id) || { id, installed: false, authenticated: false, wired: false, detail: '' };
      const sel = i === app.cursor[5];
      const dot = s.authenticated ? (s.wired ? '●' : '◐') : '○';
      const state = !s.installed ? 'MISS' : (!s.authenticated ? 'AUTH' : (s.wired ? 'REDY' : 'WIRE'));
      const col = s.authenticated && s.wired ? C.green : (s.authenticated ? C.yellow : C.red);
      const label = `${dot} ${id}`;
      if (sel) left.push(`${C.bgCyan}${C.bold} ▸ ${padRight(label, leftW - 10)} ${state} ${C.reset}`);
      else left.push(`   ${col}${padRight(label, leftW - 10)}${C.reset} ${C.dim}${state}${C.reset}`);
    }

    const id = AGENT_IDS[app.cursor[5]];
    const s = app.subs.find((x) => x.id === id) || { id, installed: false, authenticated: false, wired: false, detail: '' };
    const right = [
      `${C.bold}${id.toUpperCase()}${C.reset}  ${s.authenticated && s.wired ? `${C.bgGreen} CONNECTED ${C.reset}` : `${C.bgYellow} NEEDS SETUP ${C.reset}`}`,
      `${C.dim}${'─'.repeat(rightW - 1)}${C.reset}`,
      `Binary   : ${s.bin || '(not found in PATH)'}`,
      `Account  : ${s.detail || 'not signed in'}`,
      `Mode     : ${s.wire_mode || 'mcp'} (zero secrets in agent config)`,
      '',
      `${C.cyan}${C.bold}20 Live MCP Tools Exposed When Unlocked:${C.reset}`,
      `  Memory   : cloud_status, cloud_list/get/put_context`,
      `  Handoffs : cloud_list/get/create/claim/add_note/complete_handoff`,
      `  Secrets  : cloud_list/get/set_secret (owner-only strictly denied)`,
      `  Chains   : cloud_wallet_list/balance/tokens, cloud_chain_call`,
      `  Signing  : cloud_wallet_propose_tx/sign, cloud_wallet_proposals`,
      '',
      `${C.bold}[Enter] Launch ${id} with decrypted Circle context${C.reset}`,
      `${C.dim}[c] Connect / Wire MCP   [d] Disconnect${C.reset}`
    ];
    return buildSplit(left, right, W, H);
  };

  const hotkeysForTab = (t) => {
    if (t === 0) return 'n:New Ctx  h:New Handoff  i:Import Wallet  g:Gen Wallet  l:Launch Agent  r:Refresh';
    if (t === 1) return '↑/↓:Select  j/k:Scroll  n:New/Edit  c:Ciphertext  d:Archive  r:Refresh';
    if (t === 2) return '↑/↓:Select  n:New  c:Claim  m:Note  x:Done  u:Release  a:Launch Agent';
    if (t === 3) return '↑/↓:Select  i:Import Key  g:Gen Wallet  w:Watch Addr  b:Balance  t:Tokens  s:Send  m:Sign  v:Reveal  n:Secret  d:Archive';
    if (t === 4) return '↑/↓:Select  a:Approve & Broadcast  x:Reject  r:Refresh';
    return '↑/↓:Select  Enter:Launch Agent  c:Connect  d:Disconnect  r:Refresh';
  };

  const draw = () => {
    if (app.inModal || app.exiting) return;
    const W = Math.max(76, stdout.columns || 100);
    const H = Math.max(22, stdout.rows || 30);
    const st = app.status;
    const netTag = client.rpcUrl.includes('devnet') ? `${C.bgCyan} DEVNET ${C.reset}` : (client.rpcUrl.includes('octra.network') ? `${C.bgGreen} MAINNET ${C.reset}` : `${C.bgYellow} CUSTOM ${C.reset}`);
    const ttlStr = app.sess ? `${C.green}🔓 ${Math.ceil((app.sess.ttl_remaining_sec || 0) / 60)}m${C.reset}` : `${C.yellow}⚡ local${C.reset}`;
    const subsCompact = app.subs.map((s) => `${s.authenticated && s.wired ? C.green + '●' : (s.authenticated ? C.yellow + '◐' : C.red + '○')}${C.reset}${s.id}`).join(' ');

    const headerLeft = `${C.cyan}${C.bold}◈ OCTRACLOUD${C.reset} ${netTag} ${C.bold}${clipStr(st?.info?.name || 'Cloud', 16)}${C.reset} ${C.dim}${shortAddr(st?.circle_id || client.circleId, 8, 5)} ep${st?.meta?.key_epoch ?? client.keyEpoch}${C.reset}`;
    const headerRight = `${C.green}${st?.balance ?? '?'} OCT${C.reset}  ${subsCompact}  ${ttlStr}`;
    const gap = Math.max(2, W - visLen(headerLeft) - visLen(headerRight) - 4);

    const pendingCnt = app.proposals.filter((p) => p.status === 'pending').length;
    const tabLabels = [
      `1 ${TABS[0]}`,
      `2 ${TABS[1]} (${app.contexts.length})`,
      `3 ${TABS[2]} (${app.handoffs.length})`,
      `4 Vault (${app.wallets.length}W/${app.secrets.length}S)`,
      `5 Approvals${pendingCnt ? ` (${pendingCnt}!)` : ''}`,
      `6 ${TABS[5]}`
    ];
    const tabBar = tabLabels.map((lbl, idx) => {
      if (idx === app.tab) return `${C.bgCyan}${C.bold} ${lbl} ${C.reset}`;
      if (idx === 4 && pendingCnt > 0) return `${C.bgYellow}${C.bold} ${lbl} ${C.reset}`;
      return `${C.dim} ${lbl} ${C.reset}`;
    }).join(' ');

    const bodyH = Math.max(8, H - 7);
    let bodyLines;
    if (app.tab === 0) bodyLines = renderOverview(W, bodyH);
    else if (app.tab === 1) bodyLines = renderMemory(W, bodyH);
    else if (app.tab === 2) bodyLines = renderHandoffs(W, bodyH);
    else if (app.tab === 3) bodyLines = renderVault(W, bodyH);
    else if (app.tab === 4) bodyLines = renderApprovals(W, bodyH);
    else bodyLines = renderAgents(W, bodyH);

    const lines = [
      `${C.cyan}╭${'─'.repeat(W - 2)}╮${C.reset}`,
      `${C.cyan}│${C.reset} ${headerLeft}${' '.repeat(gap)}${headerRight} ${C.cyan}│${C.reset}`,
      `${C.cyan}╰${'─'.repeat(W - 2)}╯${C.reset}`,
      ` ${tabBar}`,
      `${C.dim}${'─'.repeat(W)}${C.reset}`,
      ...bodyLines.slice(0, bodyH),
      `${C.dim}${'─'.repeat(W)}${C.reset}`,
      ` ${app.toast}`,
      ` ${C.dim}${clipStr(`${hotkeysForTab(app.tab)}  |  1-6/←→:Tabs  ::Cmd  L:Lock&Quit  q:Quit`, W - 2)}${C.reset}`
    ];

    stdout.write('\x1b[H' + lines.map((l) => l + '\x1b[K').join('\n') + '\x1b[J');
  };

  const runModal = async (title, fields) => {
    app.inModal = true;
    stdin.removeListener('data', onKey);
    if (stdin.isTTY) stdin.setRawMode(false);
    stdout.write('\x1b[2J\x1b[H\x1b[?25h');
    stdout.write(`\n${C.cyan}${C.bold}=== ${title} ===${C.reset}\n${C.dim}(Press Ctrl+C to cancel)${C.reset}\n\n`);
    const values = {};
    try {
      for (const f of fields) {
        if (f.secret) {
          values[f.key] = await promptPassword(`  ${f.label}: `);
        } else {
          const defStr = f.default ? ` ${C.dim}[${f.default}]${C.reset}` : '';
          values[f.key] = await new Promise((resolve, reject) => {
            const rl = readline.createInterface({ input: stdin, output: stdout });
            const onSig = () => { rl.close(); reject(new Error('cancelled')); };
            rl.once('SIGINT', onSig);
            rl.question(`  ${f.label}${defStr}: `, (ans) => {
              rl.removeListener('SIGINT', onSig);
              rl.close();
              const t = String(ans ?? '').trim();
              resolve(t || f.default || '');
            });
          });
        }
      }
      return values;
    } catch {
      return null;
    } finally {
      app.inModal = false;
      stdout.write('\x1b[?25l');
      if (stdin.isTTY) {
        stdin.setRawMode(true);
        stdin.resume();
      }
      stdin.on('data', onKey);
      draw();
    }
  };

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

  const doNewContext = async () => {
    const cur = app.tab === 1 ? app.contexts[app.cursor[1]] : null;
    const ans = await runModal('Store Encrypted Memory Slot', [
      { key: 'slot', label: 'Slot name (e.g. projects/app)', default: cur?.slot || '' },
      { key: 'title', label: 'Title', default: cur?.title || '' },
      { key: 'tags', label: 'Tags (comma-separated)', default: cur?.tags?.join(',') || '' },
      { key: 'pin', label: 'Pin at top? (y/N)', default: cur?.pinned ? 'y' : 'n' },
      { key: 'body', label: 'Content', default: '' }
    ]);
    if (!ans || !ans.slot) return;
    setToast(`Encrypting and storing "${ans.slot}" onchain...`); draw();
    const res = await client.putContext({
      slot: ans.slot,
      title: ans.title || ans.slot,
      tags: ans.tags ? ans.tags.split(',').map((s) => s.trim()).filter(Boolean) : [],
      pin: ans.pin.toLowerCase().startsWith('y'),
      body: ans.body,
      agent: client.handle || 'owner'
    });
    app.rawCtxCache.delete(res.cid);
    await refreshData(true);
    setToast(`Saved ${res.slot} (cid=#${res.cid}, rev=${res.rev}, tx=${res.tx_hash?.slice(0, 12)})`, 'ok');
    draw();
  };

  const doNewHandoff = async () => {
    const ans = await runModal('Create Cross-Agent Handoff', [
      { key: 'to', label: 'Target agent (claude/codex/kimi/agy/any)', default: 'codex' },
      { key: 'title', label: 'Title' },
      { key: 'summary', label: 'Summary / instructions' },
      { key: 'ctx', label: 'Linked context slot (optional)' },
      { key: 'priority', label: 'Priority (low/normal/high/urgent)', default: 'normal' }
    ]);
    if (!ans || !ans.title) return;
    setToast('Creating encrypted handoff onchain...'); draw();
    const res = await client.createHandoff({
      fromAgent: client.handle || 'owner',
      toAgent: ans.to || 'any',
      title: ans.title,
      summary: ans.summary || '',
      ctxSlot: ans.ctx || '',
      priority: ans.priority || 'normal'
    });
    await refreshData(true);
    setToast(`Created handoff #${res.hid} -> ${ans.to} (tx=${res.tx_hash?.slice(0, 12)})`, 'ok');
    draw();
  };

  const doImportWallet = async () => {
    const ans = await runModal('Import External Wallet (E2E3 Encrypted in Circle)', [
      { key: 'name', label: 'Wallet name (e.g. eth-main or sol-ops)' },
      { key: 'chain', label: 'Chain (evm/base/arbitrum/sepolia/solana/solana-devnet/octra)', default: 'evm' },
      { key: 'key', label: 'Private key (0x hex for EVM; base58 or JSON array for Solana)', secret: true },
      { key: 'rpc', label: 'Custom RPC URL (leave blank for default)' },
      { key: 'desc', label: 'Description (optional)' }
    ]);
    if (!ans || !ans.name || !ans.key) return;
    setToast(`Encrypting and storing ${ans.chain} wallet "${ans.name}" onchain...`); draw();
    const res = await client.importWallet({
      name: ans.name,
      chain: ans.chain,
      secretInput: ans.key,
      rpcUrl: ans.rpc || '',
      description: ans.desc || ''
    });
    await refreshData(true);
    setToast(`Imported ${res.chain} wallet "${res.name}" -> ${res.address}`, 'ok');
    draw();
  };

  const doGenerateWallet = async () => {
    const ans = await runModal('Generate New External Wallet (Create-Only CAS)', [
      { key: 'name', label: 'Wallet name (e.g. base-agent or sol-dev)' },
      { key: 'chain', label: 'Chain (evm/base/arbitrum/sepolia/solana/solana-devnet/octra/octra-devnet)', default: 'base' },
      { key: 'desc', label: 'Description (optional)' }
    ]);
    if (!ans || !ans.name) return;
    setToast(`Generating and encrypting ${ans.chain} wallet "${ans.name}"...`); draw();
    const res = await client.createWallet({ name: ans.name, chain: ans.chain, description: ans.desc || '' });
    await refreshData(true);
    setToast(`Created ${res.chain} wallet "${res.name}": ${res.address}`, 'ok');
    draw();
  };

  const doAddWatchWallet = async () => {
    const ans = await runModal('Add Watch-Only External Wallet', [
      { key: 'name', label: 'Wallet name' },
      { key: 'chain', label: 'Chain (evm/base/arbitrum/sepolia/solana/btc/octra)', default: 'evm' },
      { key: 'address', label: 'Public address' },
      { key: 'rpc', label: 'Custom RPC URL (optional)' }
    ]);
    if (!ans || !ans.name || !ans.address) return;
    setToast(`Saving watch-only wallet "${ans.name}"...`); draw();
    const res = await client.addWatchWallet({ name: ans.name, chain: ans.chain, address: ans.address, rpcUrl: ans.rpc || '' });
    await refreshData(true);
    setToast(`Added watch wallet "${res.name}" (${res.chain})`, 'ok');
    draw();
  };

  const doNewSecret = async () => {
    const ans = await runModal('Store Encrypted Secret', [
      { key: 'name', label: 'Secret name (e.g. api/openai)' },
      { key: 'policy', label: 'Policy (owner-only / env-only / agent-readable)', default: 'owner-only' },
      { key: 'value', label: 'Secret value', secret: true },
      { key: 'desc', label: 'Description (optional)' }
    ]);
    if (!ans || !ans.name) return;
    setToast(`Encrypting secret "${ans.name}"...`); draw();
    const res = await client.putSecret({ name: ans.name, policy: ans.policy || 'owner-only', value: ans.value || '', description: ans.desc || '' });
    await refreshData(true);
    setToast(`Stored secret "${res.name}" (${res.policy})`, 'ok');
    draw();
  };

  const doSendFromWallet = async (w) => {
    if (w.has_signer === false) { setToast(`Wallet "${w.name}" is watch-only (import a key first).`, 'err'); draw(); return; }
    const ans = await runModal(`Send / Contract Call from ${w.name} (${w.chain})`, [
      { key: 'to', label: 'Recipient or contract address' },
      { key: 'amount', label: `Amount (${w.chain.startsWith('sol') ? 'SOL' : 'ETH'})`, default: '0' },
      { key: 'data', label: 'EVM Calldata hex (optional, leave 0x for transfer)', default: '0x' }
    ]);
    if (!ans || !ans.to) return;
    setToast(`Simulating ${w.chain} transaction...`); draw();
    const prep = await client.prepareWalletTx({ name: w.name, to: ans.to, amount: ans.amount, data: ans.data || '0x' });
    const pr = prep.prepared;
    const confirm = await runModal(`Confirm Broadcast (${w.chain})`, [
      {
        key: 'go',
        label: `Send ${pr.amount} ${pr.unit} -> ${shortAddr(pr.to, 10, 6)} | Fee ${pr.estimated_fee} | Sim: ${pr.simulation_ok ? 'OK' : 'FAIL ' + pr.simulation_output}. Type YES to sign`,
        default: 'no'
      }
    ]);
    if (!confirm || confirm.go.toUpperCase() !== 'YES') { setToast('Transaction cancelled.', 'warn'); draw(); return; }
    setToast('Signing in RAM and broadcasting...'); draw();
    const sent = await client.executePreparedWalletTx(w.name, pr);
    setToast(`Broadcast ${sent.chain} tx: ${sent.tx_hash}`, 'ok');
    app.balances.delete(w.name);
    draw();
  };

  const doSignWithWallet = async (w) => {
    if (w.has_signer === false) { setToast(`Wallet "${w.name}" is watch-only.`, 'err'); draw(); return; }
    const ans = await runModal(`Sign Off-Chain Message (${w.name} · ${w.chain})`, [
      { key: 'msg', label: 'Message text to sign' }
    ]);
    if (!ans || !ans.msg) return;
    const res = await client.signWalletMessage(w.name, ans.msg);
    setToast(`Signed: ${res.signature || res.signature_b58}`, 'ok');
    draw();
  };

  const doCommandBar = async () => {
    const ans = await runModal('Command Palette (same syntax as CLI)', [
      { key: 'cmd', label: ':' }
    ]);
    if (!ans || !ans.cmd) return;
    setToast(`Running: ${ans.cmd}`); draw();
    const out = await execShellCommand(ans.cmd, {
      client,
      cloudCliPath,
      askSecret: async (label) => {
        const s = await runModal('Secret Input', [{ key: 'v', label, secret: true }]);
        return s?.v || '';
      }
    });
    await refreshData(true);
    setToast((out || 'done').split('\n')[0], 'ok');
    draw();
  };

  const handleAction = async (fn) => {
    if (app.busy) return;
    app.busy = true;
    try {
      await fn();
    } catch (err) {
      setToast(err.message || String(err), 'err');
      draw();
    } finally {
      app.busy = false;
    }
  };

  let resolveExit;
  const donePromise = new Promise((r) => { resolveExit = r; });

  const shutdown = async (lockDaemon = false) => {
    if (app.exiting) return;
    app.exiting = true;
    clearInterval(pollTimer);
    stdin.removeListener('data', onKey);
    stdout.removeListener('resize', draw);
    leaveAltScreen();
    if (lockDaemon) {
      try { await sessionCall('lock', {}, undefined, 3000); } catch {}
      console.log(`${C.green}✓ Locked local RAM session daemon and exited Octra Cloud.${C.reset}`);
    }
    resolveExit();
  };

  const onKey = (buf) => {
    if (app.inModal || app.exiting) return;
    const key = buf.toString('utf8');

    if (key === '\u0003' || key === 'q') { shutdown(false); return; }
    if (key === 'L') { shutdown(true); return; }

    if (key >= '1' && key <= '6') {
      app.tab = Number(key) - 1;
      app.scroll = 0;
      app.revealedSecret = null;
      handleAction(async () => { await loadSelectedDetails(); draw(); });
      return;
    }
    if (key === '\t' || key === '\x1b[C') {
      app.tab = (app.tab + 1) % TABS.length;
      app.scroll = 0;
      app.revealedSecret = null;
      handleAction(async () => { await loadSelectedDetails(); draw(); });
      return;
    }
    if (key === '\x1b[Z' || key === '\x1b[D') {
      app.tab = (app.tab - 1 + TABS.length) % TABS.length;
      app.scroll = 0;
      app.revealedSecret = null;
      handleAction(async () => { await loadSelectedDetails(); draw(); });
      return;
    }

    if (key === '\x1b[A') {
      const len = listLengthForTab(app.tab);
      if (len > 0) {
        app.cursor[app.tab] = (app.cursor[app.tab] - 1 + len) % len;
        app.scroll = 0;
        app.revealedSecret = null;
        handleAction(async () => { await loadSelectedDetails(); draw(); });
      }
      return;
    }
    if (key === '\x1b[B') {
      const len = listLengthForTab(app.tab);
      if (len > 0) {
        app.cursor[app.tab] = (app.cursor[app.tab] + 1) % len;
        app.scroll = 0;
        app.revealedSecret = null;
        handleAction(async () => { await loadSelectedDetails(); draw(); });
      }
      return;
    }
    if (key === 'j') { app.scroll += 3; draw(); return; }
    if (key === 'k') { app.scroll = Math.max(0, app.scroll - 3); draw(); return; }
    if (key === 'r') { handleAction(() => refreshData(false)); return; }
    if (key === ':') { handleAction(doCommandBar); return; }

    if (app.tab === 0) {
      if (key === 'n') handleAction(doNewContext);
      else if (key === 'h') handleAction(doNewHandoff);
      else if (key === 'i') handleAction(doImportWallet);
      else if (key === 'g') handleAction(doGenerateWallet);
      else if (key === 'l') { app.tab = 5; draw(); }
      return;
    }

    if (app.tab === 1) {
      const cur = app.contexts[app.cursor[1]];
      if (key === 'n') handleAction(doNewContext);
      else if (key === 'c' && cur) {
        app.showRawCipher = !app.showRawCipher;
        app.scroll = 0;
        handleAction(async () => { await loadSelectedDetails(); draw(); });
      } else if (key === 'd' && cur) {
        handleAction(async () => {
          const ans = await runModal(`Archive "${cur.slot}"`, [{ key: 'ok', label: 'Type YES to archive', default: 'no' }]);
          if (!ans || ans.ok.toUpperCase() !== 'YES') return;
          await client.putContext({ slot: cur.slot, title: cur.title, body: cur.body, expectedRev: cur.rev, archive: true, agent: client.handle || 'owner' });
          await refreshData(true);
          setToast(`Archived ${cur.slot}`, 'ok');
          draw();
        });
      }
      return;
    }

    if (app.tab === 2) {
      const cur = app.handoffs[app.cursor[2]];
      if (key === 'n') handleAction(doNewHandoff);
      else if (key === 'c' && cur) {
        handleAction(async () => {
          setToast(`Claiming handoff #${cur.hid}...`); draw();
          const res = await client.claimHandoff(cur.hid, { lease: 300, agent: client.handle || 'owner' });
          app.handoffCache.delete(cur.hid);
          await refreshData(true);
          await loadSelectedDetails();
          setToast(`Claimed #${cur.hid} until epoch ${res.lease_until}`, 'ok');
          draw();
        });
      } else if (key === 'm' && cur) {
        handleAction(async () => {
          const ans = await runModal(`Add Checkpoint Note to #${cur.hid}`, [{ key: 'body', label: 'Checkpoint note' }]);
          if (!ans || !ans.body) return;
          await client.addHandoffNote(cur.hid, { agent: client.handle || 'owner', body: ans.body });
          app.handoffCache.delete(cur.hid);
          await refreshData(true);
          await loadSelectedDetails();
          setToast(`Added note to #${cur.hid}`, 'ok');
          draw();
        });
      } else if (key === 'x' && cur) {
        handleAction(async () => {
          const ans = await runModal(`Complete Handoff #${cur.hid}`, [{ key: 'summary', label: 'Completion summary' }]);
          if (!ans) return;
          await client.updateHandoffStatus(cur.hid, 'done', { agent: client.handle || 'owner', summary: ans.summary || 'completed' });
          app.handoffCache.delete(cur.hid);
          await refreshData(true);
          await loadSelectedDetails();
          setToast(`Marked handoff #${cur.hid} done`, 'ok');
          draw();
        });
      } else if (key === 'u' && cur) {
        handleAction(async () => {
          await client.updateHandoffStatus(cur.hid, 'release', { agent: client.handle || 'owner' });
          app.handoffCache.delete(cur.hid);
          await refreshData(true);
          await loadSelectedDetails();
          setToast(`Released handoff #${cur.hid}`, 'ok');
          draw();
        });
      } else if (key === 'a' && cur) {
        const target = AGENT_IDS.includes(cur.to_agent) ? cur.to_agent : 'claude';
        handleAction(() => runInteractiveSubprocess(async () => {
          await launchAgent(target, { client, handoffId: cur.hid, claim: cur.status === 'open', cloudCliPath });
        }));
      }
      return;
    }

    if (app.tab === 3) {
      const items = vaultItems();
      const sel = items[app.cursor[3]];
      if (key === 'i') handleAction(doImportWallet);
      else if (key === 'g') handleAction(doGenerateWallet);
      else if (key === 'w') handleAction(doAddWatchWallet);
      else if (key === 'n') handleAction(doNewSecret);
      else if ((key === 'b' || key === '\r' || key === '\n') && sel?.itemKind === 'wallet') {
        handleAction(async () => {
          const w = sel.data;
          setToast(`Querying live ${w.chain} balance for ${w.name}...`); draw();
          const bal = await client.getWalletBalance(w.name);
          app.balances.set(w.name, bal);
          setToast(`${w.name}: ${bal.balance} ${bal.unit}`, 'ok');
          draw();
        });
      } else if (key === 't' && sel?.itemKind === 'wallet') {
        handleAction(async () => {
          const w = sel.data;
          let tokenList = [];
          if (!w.chain.startsWith('sol')) {
            const ans = await runModal(`Query ERC-20 Balances (${w.name})`, [{ key: 'tokens', label: 'ERC-20 contract address(es), comma-separated' }]);
            if (!ans || !ans.tokens) return;
            tokenList = ans.tokens.split(',').map((s) => s.trim()).filter(Boolean);
          }
          setToast(`Fetching ${w.chain} tokens for ${w.name}...`); draw();
          const tRes = await client.getWalletTokens(w.name, tokenList);
          app.tokens.set(w.name, tRes.tokens || []);
          setToast(`Found ${(tRes.tokens || []).length} token entries for ${w.name}`, 'ok');
          draw();
        });
      } else if (key === 's' && sel?.itemKind === 'wallet') {
        handleAction(() => doSendFromWallet(sel.data));
      } else if (key === 'm' && sel?.itemKind === 'wallet') {
        handleAction(() => doSignWithWallet(sel.data));
      } else if (key === 'v' && sel?.itemKind === 'secret') {
        handleAction(async () => {
          const s = sel.data;
          if (app.revealedSecret && app.revealedSecret.name === s.name) {
            app.revealedSecret = null;
          } else {
            const full = await client.getSecret(s.name, { callerRole: 'owner' });
            app.revealedSecret = { name: s.name, value: full?.value ?? '' };
          }
          draw();
        });
      } else if (key === 'd' && sel) {
        handleAction(async () => {
          const name = sel.data.name;
          const ans = await runModal(`Archive "${name}"`, [{ key: 'ok', label: 'Type YES to archive', default: 'no' }]);
          if (!ans || ans.ok.toUpperCase() !== 'YES') return;
          const cur = await client.getSecret(name, { callerRole: 'owner' });
          if (cur) {
            await client.putSecret({ name: cur.name, kind: cur.kind, policy: cur.policy, value: '', chain: cur.chain, address: cur.address, rpcUrl: cur.rpc_url, archive: true, expectedRev: cur.rev });
          }
          await refreshData(true);
          setToast(`Archived "${name}"`, 'ok');
          draw();
        });
      }
      return;
    }

    if (app.tab === 4) {
      const p = app.proposals[app.cursor[4]];
      if (key === 'a' && p && p.status === 'pending') {
        handleAction(async () => {
          const summary = p.kind === 'tx'
            ? `${p.prepared?.amount || ''} ${p.prepared?.unit || ''} -> ${shortAddr(p.prepared?.to || '', 10, 6)} on ${p.chain}`
            : `sign message with ${p.wallet} (${p.chain})`;
          const ans = await runModal(`Approve Proposal #${p.id}`, [
            { key: 'go', label: `Confirm ${summary}? Type YES to sign in RAM`, default: 'no' }
          ]);
          if (!ans || ans.go.toUpperCase() !== 'YES') return;
          setToast(`Signing & executing proposal #${p.id}...`); draw();
          const res = await sessionCall('wallet_approve', { id: p.id });
          await refreshData(true);
          setToast(`Proposal #${p.id} executed: ${res.proposal?.result?.tx_hash || res.proposal?.result?.signature || res.proposal?.result?.signature_b58 || 'ok'}`, 'ok');
          draw();
        });
      } else if (key === 'x' && p && p.status === 'pending') {
        handleAction(async () => {
          await sessionCall('wallet_reject', { id: p.id, reason: 'rejected in TUI' });
          await refreshData(true);
          setToast(`Rejected proposal #${p.id}`, 'warn');
          draw();
        });
      }
      return;
    }

    if (app.tab === 5) {
      const id = AGENT_IDS[app.cursor[5]];
      if (key === '\r' || key === '\n') {
        handleAction(() => runInteractiveSubprocess(async () => {
          await launchAgent(id, { client, cloudCliPath });
        }));
      } else if (key === 'c') {
        handleAction(() => runInteractiveSubprocess(async () => {
          const res = await connectAgent(id, { cloudCliPath });
          console.log(res.ok ? `✓ ${id}: ${res.wired.detail}` : `✗ ${id}: ${res.error}`);
        }));
      } else if (key === 'd') {
        handleAction(async () => {
          unwireAgentIntegration(id);
          await refreshData(true);
          setToast(`Disconnected ${id}`, 'warn');
          draw();
        });
      }
    }
  };

  const pollTimer = setInterval(pollSessionOnly, 2500);
  if (pollTimer.unref) pollTimer.unref();

  enterAltScreen();
  stdout.on('resize', draw);
  stdin.on('data', onKey);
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
