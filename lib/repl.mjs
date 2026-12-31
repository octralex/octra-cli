import readline from 'node:readline';
import { AGENT_IDS, agentDisplayName, connectAgent, inspectAllAgents, launchAgent, resolveAgentId, unwireAgentIntegration } from './agents.mjs';
import { isChatSyncSlot, isLocalOnlyContext, isLocalOnlyHandoff, LOCAL_ONLY_TAG } from './client.mjs';
import { historyDetails } from './history.mjs';
import { localTaskOptions, parseLocalModelConfig, runLocalModelTurn } from './local-model.mjs';
import { executeIntent, findWallet } from './intents.mjs';
import { loadLocalConfig, ownerSessionToken, pingSession, sessionCall, updateWorkspaceVault } from './session.mjs';

import { brand, clearScreen, promptPassword, short as shortAddr } from './portal.mjs';
import { printReview, showTable } from './cli-output.mjs';
import { clean, columns, theme, wrap } from './terminal.mjs';
import { agentState, chainName, tokenAmount } from './workspace.mjs';

const style = theme();
const BOOL_FLAGS = new Set([
  'all', 'pin', 'private', 'claim', 'print', 'login', 'skip-login', 'raw', 'force',
  'watch-only', 'yes', 'json', 'devnet', 'mainnet', 'archive'
]);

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

export async function renderDashboard(client) {
  const [st, ctx, hf, vault, sess] = await Promise.all([
    client.getStatus(), client.listContexts({ limit: 100 }), client.listHandoffs({ status: 'open', limit: 100 }),
    client.listSecrets({ limit: 100 }).catch(() => null), pingSession()
  ]);
  const t = theme();
  const count = (x, n) => n + (x.truncated ? '+' : '');
  const wallets = vault?.secrets.filter(s => s.kind === 'wallet').length;
  const facts = [
    'circle   ' + st.circle_id,
    'owner    ' + st.address,
    'session  ' + (sess?.circle_id === client.circleId ? 'agents unlocked' : 'shell only'),
    count(ctx, ctx.contexts.length) + ' notes   ' + count(hf, hf.handoffs.length) + ' open handoffs',
    vault ? count(vault, wallets + 1) + ' wallets   ' + count(vault, vault.secrets.length - wallets) + ' secrets' : 'vault unavailable'
  ];
  console.log('\n' + brand(t) + '  ' + clean(st.info?.name || st.handle) + '  ' + t.mint(clean(st.balance ?? '?') + ' OCT'));
  for (const row of facts) console.log(wrap(row, columns()).join('\n'));
  console.log(t.muted('help for commands   exit to leave') + '\n');
}

function printShellHelp() {
  showTable('line mode', [
    ['status', 'refresh your workspace'],
    ['do', 'try do balances or do handoff to codex: check tests'],
    ['subs', 'agent connections and login status'],
    ['connect', 'connect <agent> or disconnect <agent>'],
    ['run', 'run <agent> [--handoff <id>] [--ctx <slot>] [--print]'],
    ['run local', 'run local --prompt <text> or run local --handoff <id> [--claim]'],
    ['receive', 'receive [wallet] to show the funding address'],
    ['history', 'history [wallet] [--limit 10]'],
    ['ctx', 'ls, show, put, rm. use put --private for a local-only note.'],
    ['handoff', 'ls, show, new, claim, note, done, release'],
    ['wallet', 'ls, import, new, add, balance, history, tokens, proposals, approve, reject'],
    ['secret', 'ls, set, get, rm'],
    ['chain', 'call --chain <network> --method <rpc>'],
    ['workspace', 'members, passwd, rotate-key, withdraw'],
    ['exit', 'leave line mode']
  ]);
}

async function execShellCommand(line, { client, cloudCliPath, askSecret }) {
  const tokens = splitShellArgs(line);
  if (!tokens.length) return '';
  const cmd = tokens[0].toLowerCase();
  const rest = tokens.slice(1);
  const { opts, pos } = parseMiniFlags(rest);

  if (cmd === 'history' || (cmd === 'wallet' && ['history', 'txs'].includes(pos[0]))) {
    const name = pos[cmd === 'wallet' ? 1 : 0] || 'octra';
    const res = await client.getWalletHistory(name, { limit: Number(opts.limit || 10) });
    showTable('transaction history', historyDetails(res, res));
    return '';
  }
  if (cmd === 'receive' || cmd === 'fund') {
    const name = pos[0] || 'octra';
    const { primary_wallet, wallets } = await client.listWallets();
    const w = findWallet([primary_wallet, ...wallets].filter(Boolean), name);
    if (!w) throw new Error('wallet "' + name + '" not found');
    showTable('receive', [['wallet', w.name], ['network', chainName(w.chain)], ['address', w.address]]);
    return '';
  }
  if (cmd === 'do' || cmd === 'intent') {
    const text = rest.join(' ').trim();
    if (!text) throw new Error('usage: do <natural-language intent>');
    const sess = await pingSession();
    if (sess && sess.session_protocol === 3 && sess.circle_id === client.circleId && sess.address === client.signer.address && sess.rpc_url === client.rpcUrl) {
      const auth = client.signer?.privB64
        ? { session_id: sess.session_id, owner_token: ownerSessionToken(client, sess) }
        : { session_id: sess.session_id };
      const res = await sessionCall('intent_run', { ...auth, intent: text, agent: client.handle || 'shell' });
      if (res.requires_approval && res.result?.proposal_id) {
        return `queued approval #${res.result.proposal_id}: ${res.result.wallet} (${res.result.chain}) -> ${res.result.to || 'sign'}. approve in approvals tab or "wallet approve ${res.result.proposal_id}".`;
      }
      return JSON.stringify(res.result, null, 2);
    }
    const res = await executeIntent(client, text, { agent: client.handle || 'shell' });
    if (res.requires_approval) {
      return `requires approval. review with octra do or open /send in the full-screen workspace.`;
    }
    return JSON.stringify(res.result, null, 2);
  }
  if (cmd === 'subs') {
    const subs = inspectAllAgents();
    return subs.map((s) => `${agentDisplayName(s.id)}  ${agentState(s)}  ${s.detail}`).join('\n');
  }
  if (cmd === 'connect') {
    const targets = (!pos[0] || pos[0] === 'all') ? AGENT_IDS : [pos[0]];
    const lines = [];
    for (const id of targets) {
      const res = await connectAgent(id, { forceLogin: Boolean(opts.login), cloudCliPath });
      lines.push(res.ok ? `${style.tick} ${agentDisplayName(id)}  ${res.wired.detail}` : `! ${agentDisplayName(id)}  ${res.error}`);
    }
    return lines.join('\n');
  }
  if (cmd === 'disconnect') {
    const targets = (!pos[0] || pos[0] === 'all') ? AGENT_IDS : [pos[0]];
    for (const id of targets) unwireAgentIntegration(id);
    return `disconnected ${targets.map(agentDisplayName).join(', ')}`;
  }
  if (cmd === 'ctx') {
    const sub = pos[0] || 'ls';
    if (sub === 'ls' || sub === 'list') {
      const res = await client.listContexts({ includeArchived: Boolean(opts.all) });
      if (!res.contexts.length) return '(no contexts)';
      return res.contexts.map((c) => c.locked
        ? `#${c.cid} [locked] ${c.error}`
        : `${c.pinned ? style.small : ' '} #${c.cid} ${c.slot}${isLocalOnlyContext(c) ? ' [local-only]' : ''} (rev ${c.rev}, by ${c.agent || c.last_editor}): ${c.title}`).join('\n');
    }
    if (sub === 'show' || sub === 'get') {
      if (isChatSyncSlot(pos[1])) throw new Error('chat sync slots are managed by /chat sync');
      const c = await client.getContext(pos[1]);
      if (!c) return `context "${pos[1]}" not found`;
      if (isChatSyncSlot(c.slot)) throw new Error('chat sync slots are managed by /chat sync');
      return `[${c.slot}] ${c.title} (cid=${c.cid}, rev=${c.rev})\n${c.body}`;
    }
    if (sub === 'put' || sub === 'set') {
      const slot = pos[1];
      if (!slot) throw new Error('usage: ctx put <slot> --body "..." [--title "..."] [--pin]');
      if (isChatSyncSlot(slot)) throw new Error('chat sync slots are managed by /chat sync');
      const body = opts.body ?? pos.slice(2).join(' ');
      const tags = opts.tags ? String(opts.tags).split(',').map(s => s.trim()).filter(Boolean) : [];
      if (opts.private && !tags.includes(LOCAL_ONLY_TAG)) tags.push(LOCAL_ONLY_TAG);
      const res = await client.putContext({
        slot,
        title: opts.title || slot,
        body,
        summary: opts.summary || '',
        tags,
        agent: client.handle || 'shell',
        pin: Boolean(opts.pin)
      });
      return `saved ${res.slot} (cid=${res.cid}, rev=${res.rev}, tx=${res.tx_hash?.slice(0, 12)})`;
    }
    if (sub === 'rm' || sub === 'archive') {
      if (isChatSyncSlot(pos[1])) throw new Error('chat sync slots are managed by /chat sync');
      const cur = await client.getContext(pos[1]);
      if (!cur) throw new Error(`context "${pos[1]}" not found`);
      if (isChatSyncSlot(cur.slot)) throw new Error('chat sync slots are managed by /chat sync');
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
      return res.handoffs.map((h) => `#${h.hid} [${h.status}]${isLocalOnlyHandoff(h) ? ' [local-only]' : ''} ${h.from_agent || '?'}->${h.to_agent} ${h.title}`).join('\n');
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
        isPrivate: Boolean(opts.private),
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
      const value = opts.value !== undefined ? String(opts.value) : await askSecret(`secret value for "${name}": `);
      const res = await client.putSecret({
        name,
        kind: opts.kind || 'secret',
        policy: opts.policy || 'owner-only',
        value,
        description: opts.desc || '',
        tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()) : []
      });
      return `saved ${res.name}  /  ${res.policy}`;
    }
    if (sub === 'get' || sub === 'show') {
      const s = await client.getSecret(pos[1], { callerRole: 'owner' });
      if (!s) return `secret "${pos[1]}" not found`;
      return `${s.name}  ${s.policy}  ${s.value || "(empty)"}`;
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
      if (res.primary_wallet) rows.push(`${style.star} octra  /  ${res.primary_wallet.chain}  /  primary  ${res.primary_wallet.address}`);
      for (const w of res.wallets) rows.push(`${w.name}  /  ${w.chain}  /  ${w.has_signer === false ? 'watch only' : 'signer'}  ${w.address}`);
      return rows.length ? rows.join('\n') : '(no wallets)';
    }
    if (sub === 'new') {
      const name = pos[1];
      const chain = opts.chain || 'octra';
      if (!name) throw new Error('usage: wallet new <name> --chain <chain>');
      const res = await client.createWallet({ name, chain, description: opts.desc || '', rpcUrl: opts.rpc || '', overwrite: Boolean(opts.force) });
      return `created ${res.chain} wallet "${res.name}": ${res.address}`;
    }
    if (sub === 'import') {
      const name = pos[1];
      if (!name || !opts.chain) throw new Error('usage: wallet import <name> --chain <chain> [--key "..."]');
      const secretInput = opts.key !== undefined ? String(opts.key) : await askSecret(`private key for ${opts.chain} wallet "${name}": `);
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
      return tRes.tokens.map((t) => `${t.symbol || shortAddr(t.mint || t.contract)}: ${tokenAmount(t)}`).join('\n');
    }
    const sess = await pingSession();
    if (!sess || sess.circle_id !== client.circleId || sess.address !== client.signer.address || sess.rpc_url !== client.rpcUrl) {
      throw new Error('open a matching agent session with octra unlock');
    }
    const session_id = sess.session_id;
    if (sub === 'proposals' || sub === 'approvals') {
      const res = await sessionCall('wallet_proposals', { status: opts.status || 'all', session_id });
      if (!res.proposals.length) return '(no proposals)';
      return res.proposals.map((p) => `#${p.id} [${p.status}] ${p.kind} ${p.wallet} (${p.chain}) by ${p.agent}`).join('\n');
    }
    if (sub === 'approve') {
      const id = Number(pos[1]);
      const { proposals } = await sessionCall('wallet_proposals', { status: 'pending', session_id });
      const request = proposals.find(o => o.id === id);
      if (!request) throw new Error('pending request not found');
      if (!process.stdin.isTTY && opts.yes !== true) throw new Error('non-interactive approval requires an explicit --yes');
      if (opts.yes !== true) {
        printReview(request);
        const answer = await readLine('  type YES to approve or enter to cancel > ');
        if (answer?.trim().toUpperCase() !== 'YES') return 'cancelled';
      }
      const res = await sessionCall('wallet_approve', { id, session_id, owner_token: ownerSessionToken(client, sess) });
      return `approved #${res.proposal.id}: ${res.proposal.result?.tx_hash || res.proposal.result?.signature || res.proposal.result?.signature_b58 || 'ok'}`;
    }
    if (sub === 'reject') {
      const res = await sessionCall('wallet_reject', { id: Number(pos[1]), session_id, owner_token: ownerSessionToken(client, sess), reason: opts.reason || 'rejected by owner' });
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
    if (!process.stdin.isTTY && opts.yes !== true) throw new Error('non-interactive withdrawal requires an explicit --yes');
    if (opts.yes !== true) {
      const primary = client.primaryOctraWalletMeta?.() || { chain: 'octra', address: client.signer?.address || '' };
      printReview({ kind: 'tx', wallet: 'octra', chain: primary.chain, address: primary.address,
        prepared: { to, amount: String(amt), unit: 'OCT', family: 'octra' } });
      const answer = await readLine('  type YES to approve or enter to cancel > ');
      if (answer?.trim().toUpperCase() !== 'YES') return 'cancelled';
    }
    const res = await client.withdrawOct(to, amt);
    return `withdrew ${amt} OCT -> ${to} (tx=${res.tx_hash?.slice(0, 12)})`;
  }
  if (cmd === 'members') {
    const res = await client.listAllMembers();
    return res.members.map((m) => `${m.allowed ? 'allow' : 'revoked'} role=${m.role} ${m.addr}`).join('\n');
  }
  if (cmd === 'passwd') {
    const p1 = await askSecret('new workspace password (12+ chars): ');
    const p2 = await askSecret('confirm new password: ');
    if (p1 !== p2) throw new Error('passwords do not match');
    const res = await client.changePassword(p1);
    if (res?.vault_v2) updateWorkspaceVault(client.circleId, res.vault_v2);
    return `password rotated (${res.rewrapped_epochs} epochs re-wrapped)`;
  }
  if (cmd === 'rotate-key') {
    const res = await client.rotateKeyEpoch({ revokeAddr: pos[0] || '' });
    return `rotated to key_epoch=${res.key_epoch}`;
  }
  throw new Error(`unknown command "${cmd}"`);
}

function readLine(label, history = []) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout,
      terminal: process.env.TERM !== 'dumb' && Boolean(process.stdout.isTTY), history: [...history] });
    rl.once('SIGINT', () => rl.close());
    rl.once('close', () => resolve(null));
    rl.question(label, answer => { resolve(answer); rl.close(); });
  });
}

async function* shellInput() {
  if (!process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    try { yield* rl; } finally { rl.close(); }
    return;
  }
  const history = [];
  for (;;) {
    const answer = await readLine(style.title('octra') + ' ' + style.sky(style.arrow) + ' ', history);
    if (answer === null) break;
    if (answer && !/--(?:key|password|value)\b/.test(answer)) history.unshift(answer);
    if (history.length > 50) history.pop();
    yield answer;
  }
}

export async function runClassicRepl({ client, cloudCliPath }) {
  await renderDashboard(client);
  for await (const rawLine of shellInput()) {
    const line = rawLine.trim();
    const tokens = splitShellArgs(line);
    if (!tokens.length) continue;
    const cmd = tokens[0].toLowerCase();
    const { opts, pos } = parseMiniFlags(tokens.slice(1));
    try {
      if (['exit', 'quit', 'q'].includes(cmd)) break;
      if (cmd === 'clear') { clearScreen(); await renderDashboard(client); }
      else if (cmd === 'help' || cmd === '?') printShellHelp();
      else if (cmd === 'dashboard' || cmd === 'status') await renderDashboard(client);
      else if (cmd === 'run') {
        const agentId = resolveAgentId(pos[0]);
        if (agentId === 'local') {
          const config = parseLocalModelConfig(loadLocalConfig().local_model);
          if (!config) throw new Error('configure a model with octra local set --model <name>');
          const task = localTaskOptions(opts, pos.slice(1));
          const res = await runLocalModelTurn({ config, client, promptLocalOnly: task.handoffId == null, ...task });
          console.log(wrap(clean(res.stdout, true), columns()).join('\n'));
          continue;
        }
        const res = await launchAgent(agentId, {
          client, cloudCliPath,
          handoffId: opts.handoff ? Number(opts.handoff) : null,
          ctxSlots: opts.ctx ? String(opts.ctx).split(',').map(s => s.trim()).filter(Boolean) : [],
          prompt: opts.prompt || pos.slice(1).join(' '),
          printMode: Boolean(opts.print), claim: Boolean(opts.claim)
        });
        if (opts.print && res.stdout) console.log(clean(res.stdout, true));
        if (opts.print && res.stderr) console.error(clean(res.stderr, true));
      } else {
        const out = await execShellCommand(line, { client, cloudCliPath, askSecret: promptPassword });
        if (out) console.log(wrap(out, columns()).join('\n'));
      }
    } catch (err) {
      console.log(style.rose('! ') + clean(err.message || err));
    }
  }
}
