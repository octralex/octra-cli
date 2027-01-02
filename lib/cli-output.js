import { computeReceipt, reviewTitle, isPresent } from './ui-helpers.js';
import * as ws from './workspace.js';
import { fieldRows } from './screen-layout.js';
import { brand, portalSelect } from './portal.js';
import { theme, columns, clean, wrap } from './terminal.js';
import { historyDetails } from './history.js';
import { formatOctRaw } from './networks.js';
export function printReview(p, output = process.stderr) {
  const t = theme(process.env, output.isTTY);
  const rows = fieldRows(t, ws.reviewFields(p), Math.min(92, (output.columns || 80) - 5));
  output.write('\n  ' + t.gold(t.star) + ' ' + t.title(reviewTitle(p.kind)) + '\n\n  ' + rows.join('\n  ') + '\n\n');
}
export function agentRows(agents) {
  const tools = a => a.wired && (a.id === 'kimi' ? 'skill + CLI' : 'MCP');
  const label = a => [ws.agentState(a), tools(a), a.authenticated && a.detail].filter(Boolean).join(' / ');
  return agents.map(a => [ws.agentName(a.id), label(a)]);
}
export function showTable(title, rows, t = theme(), w = columns()) {
  const [lines, header] = [fieldRows(t, rows, Math.min(94, w - 4)), '  ' + t.iris(t.star) + ' ' + t.title(clean(title))];
  console.log('\n' + header + '\n\n  ' + (lines.length ? lines.join('\n  ') : t.muted('nothing here yet')) + '\n');
}
function summary(data, command) {
  const table = (title, obj, more = []) => [title, [...Object.entries(obj).filter(([, v]) => isPresent(v) && v !== ''), ...more]];
  const {
    name,
    network,
    address,
    circle_id: circle,
    workspace_id: workspace,
    handle,
    owner,
    privacy_class,
    privacy_error
  } = data;
  const { balance, amount_raw, tx_hash: receipt } = data;
  const isLocalOut = data.workspace_mode === 'local' || (!circle && Boolean(workspace));
  const privacy = isLocalOut ? 'local (device only)' : privacy_error || !privacy_class ? 'privacy unverified' : privacy_class;
  const idField = circle ? { circle } : workspace ? { workspace } : {};
  if (command === 'status') {
    const about = { name: data.info?.name, ...idField, owner: handle, address, privacy, privacy_error };
    const amount = isPresent(balance) ? balance + ' OCT' : 'unavailable';
    const funds = { 'public balance': amount, 'encrypted balance': ws.encryptedBalanceLabel(data) };
    const session = data.session_daemon ? 'unlocked' : 'direct';
    const fields = { ...about, ...funds, 'key epoch': data.meta?.key_epoch, session };
    return table('workspace', fields, agentRows(data.subscriptions || []));
  }
  if (command === 'wallet' && data.has_signer !== undefined && !('balance' in data || data.tokens || data.transactions)) {
    const access = data.has_signer ? 'signer' : 'watch only';
    return table('wallet saved', { name, network: ws.chainName(data.chain), address, access, receipt });
  }
  if (command === 'withdraw' && isPresent(amount_raw))
    return table('transaction submitted', { to: data.to, amount: formatOctRaw(amount_raw) + ' OCT', receipt });
  if (data.chat_sync) {
    const { mode, badge, paused, pause_reason, gen, queued, max_budget_ou, spent_ou, note } = data;
    const budget = isPresent(max_budget_ou) ? (spent_ou || 0) + '/' + max_budget_ou + ' OU' : '';
    return table('chat sync', { mode, status: badge, paused, pause_reason, generation: gen?.slice(0, 12), queued, budget, note });
  }
  if (command === 'cron' && data.routines) {
    const detail = r =>
      [r.id, r.schedule, '@' + r.agent, r.enabled ? '' : 'paused', r.last_status, r.last_run].filter(Boolean).join('  ');
    const routines = data.routines.map(r => [r.name, detail(r)]);
    return table('routines', { runner: data.runner_status?.detail }, routines);
  }
  if (command === 'recovery') {
    const [status, password] = [data.verified ? 'verified (read-only restore passed)' : 'exported', 'keep password separate'];
    return table('recovery file', { status, file: data.file, network, ...idField, handle, owner, privacy, password });
  }
  if (command === 'agent' && Array.isArray(data.agents))
    return ['custom agents', data.agents.map(a => [a.id, `${a.label || a.id} / ${a.bin || ''}`])];
  if (command === 'claim' && Array.isArray(data.claimable)) {
    const { scanned = 0, claimable, note } = data;
    const outputs = claimable.map(o => ['#' + o.id, o.amount + ' OCT (ep ' + (o.epoch ?? '?') + ')']);
    return table('stealth claim', { scanned, claimable: claimable.length, note }, outputs);
  }
  if (['receive', 'fund'].includes(command)) {
    const details = {
      wallet: data.wallet || 'octra',
      network: ws.chainName(network),
      address,
      ...idField,
      explorer: data.explorer
    };
    const amount = isPresent(balance) ? balance + ' OCT' : '';
    const { send: funding, bridging: bridge } = data.docs || {};
    return table('receive ' + (data.unit || 'OCT'), { ...details, balance: amount, funding, bridge });
  }
  if (command === 'wallet' && Array.isArray(data.transactions)) return ['transaction history', historyDetails(data, data)];
  if (command === 'local' && data.runtimes)
    return ['local models', data.runtimes.flatMap(r => r.models.map(model => [r.runtime, model + ' / ' + r.url]))];
  if (command === 'local' && 'configured' in data) {
    if (!data.local_model) return table('local model', { status: 'not configured', next: 'octra local detect' });
    const { model, label, url: endpoint, max_tool_rounds, token_secret } = data.local_model;
    return table('local model', { model, label, endpoint, 'tool rounds': max_tool_rounds, 'token secret': token_secret });
  }
  if (command === 'local' && data.cleared) return ['local model', [['status', 'removed']]];
  if (command === 'passwd') {
    if (data.workspace_id && !data.rewrapped_epochs) {
      const fields = {
        workspace: data.workspace_id,
        'key epoch': data.key_epoch,
        'local store': 're-encrypted',
        session: data.session_locked ? 'locked' : '',
        warning: data.session_lock_warning || '',
        backup: 'export a fresh .octra.json backup (older backups still open with your old password)'
      };
      return table('password updated', fields);
    }
    const localVault = data.vault_updated ? 'updated' : 'unchanged';
    const fields = {
      'rewrapped epochs': data.rewrapped_epochs,
      receipt,
      'vault receipt': data.vault_tx,
      'local vault': localVault
    };
    return table('password updated', fields);
  }
  if (command === 'rotate-key') {
    const fields = {
      'key epoch': data.key_epoch,
      revoked: data.revoked,
      'members rewrapped': data.rewrapped_members,
      'password rotated': data.password_rotated ? 'yes' : '',
      receipt,
      warning: data.warning || data.session_sync_warning
    };
    return table('workspace key rotated', fields);
  }
  if (command === 'lock') return ['session', [['state', data.locked ? 'locked' : data.note]]];
  if (command === 'unlock') {
    const expires = data.expires_at && new Date(data.expires_at).toISOString();
    return table('session', { state: 'unlocked', ...idField, address, expires });
  }
  if (data.intent && data.result) return summary(data.result, data.intent.action);
  const { wallet, to, unit, chain, amount } = data;
  const networkLabel = ws.chainName(chain);
  if (data.proposal_id) {
    const [status, next] = ['pending owner review', 'open approvals in octra'];
    return table('request #' + data.proposal_id, { status, wallet, network: networkLabel, next });
  }
  if (data.proposal) return ['request #' + data.proposal.id + ' / ' + data.proposal.status, ws.reviewFields(data.proposal)];
  const approval = p => ['#' + p.id, [ws.proposalTitle(p), ws.agentName(p.agent), p.status].join(' / ')];
  if (Array.isArray(data.proposals)) return ['approvals', data.proposals.map(approval)];
  if (Array.isArray(data.balances)) return ['balances', data.balances.map(b => [b.name, b.error || b.balance + ' ' + b.unit])];
  if (isPresent(balance) && (unit || command === 'balance'))
    return table(name || 'balance', { address, network: networkLabel, balance: balance + ' ' + (unit || 'OCT') });
  if (Array.isArray(data.wallets)) {
    const describe = w => {
      if (w.locked) return [[w.name, 'locked / run octra security']];
      const kind = w.is_primary ? 'primary' : w.has_signer === false ? 'watch only' : 'signer';
      const title = [w.name, ws.chainName(w.chain) + ' / ' + kind];
      return [title, ['address', w.address]];
    };
    return ['wallets', [data.primary_wallet, ...data.wallets].filter(Boolean).flatMap(describe)];
  }
  if (Array.isArray(data.contexts))
    return ['memory', data.contexts.map(n => [n.slot || '#' + n.cid, n.locked ? 'locked' : n.title || n.slot])];
  const job = h => [h.title, ws.agentName(h.to_agent), ws.handoffStatus(h)].filter(Boolean).join(' / ');
  if (Array.isArray(data.handoffs)) return ['handoffs', data.handoffs.map(h => ['#' + h.hid, job(h)])];
  if (Array.isArray(data.secrets))
    return ['secrets', data.secrets.map(s => [s.name || '#' + s.sid, s.locked ? 'locked' : s.kind + ' / ' + s.policy])];
  if (Array.isArray(data.tokens)) return [ws.tokenTitle(data), data.tokens.map(ws.tokenRow)];
  if (data.verified && data.certificate) {
    const review = [...computeReceipt(data), ['output', data.text || data.output_json]];
    return table('compute verified', { circle, method: data.method_name }, review);
  }
  if (command === 'model' && 'configured' in data) {
    const { label, circle_id, method_name: method, expected_validator_set_hash: hash } = data.model || {};
    const extra = data.configured ? { 'onchain preview': label || circle_id, method, 'pinned set': hash } : {};
    return table('models', { ...data.agent_models, ...extra });
  }
  if (['encrypt', 'decrypt', 'stealth', 'claim', 'key_switch'].includes(data.op) && (receipt || Array.isArray(data.claimed))) {
    const fields = {
      operation: data.op,
      to: data.to,
      amount: data.amount ? data.amount + ' OCT' : '',
      claimed: Array.isArray(data.claimed) ? String(data.claimed.length) : '',
      'key switch': data.key_switch_tx,
      receipt,
      epoch: data.epoch
    };
    return table(data.op + ' confirmed', fields);
  }
  if (receipt && ['wallet', 'withdraw', 'send', 'circle_call'].includes(command)) {
    const total = amount && amount + ' ' + (unit || '');
    return table('transaction submitted', { wallet: name || wallet, network: networkLabel, to, address, amount: total, receipt });
  }
}
export function outputFor(command, opts, data) {
  const formatted = process.stdout.isTTY && !opts.json && !opts.raw && !['circle', 'chain', 'wallet-new'].includes(command);
  const table = formatted && data && typeof data === 'object' && summary(data, command);
  if (table) return showTable(...table);
  console.log(typeof data === 'string' ? data : JSON.stringify(data, null, 2));
}
const guide =
  `workspace demo shell setup privacy fund lock clear reset-devices chat recovery status capacity docs resume | setup, networks, unlock and status
  [--repl | --no-tui]   ·   octra demo [--chat]
  init [--devnet | --mainnet] [--privacy scoped|sealed|circle|public] [--local-vault] [--with-member-key] [--rpc <url>] [--no-shell]
  deploy --wallet <file> [--name <name>] [--handle <owner>] [--privacy scoped|sealed|circle|public] [--local-vault] [--with-member-key] [--recovery-out <path>]
  join --recovery <file.octra.json> [--no-unlock]
  join --circle <address> [--owner <verified-owner-address>] [--vault <V2:...>] [--handle <owner>] [--no-unlock]
  unlock [--ttl 1800] ; status|resume|capacity|privacy|security|version [--json] ; clear|lock|reset-devices
  recovery export [--out <path>] or octra recovery verify <file>
  docs sync [--force] or octra docs status|ls|search|get|circle [--json]
  chat sync [status | enable [--cap <oct>] [--yes] | pause | resume | off | memory-only | cap <oct> | now [--retry-unknown]] [--json]
agents model agent mcp-server | connect, models, custom harnesses and launch
  local detect|show|clear
  local set --model <name> [--url http://127.0.0.1:11434/v1] [--label <name>] [--max-rounds 0..16] [--token-secret <vault name>]
  model set <claude|codex|kimi|antigravity|custom-id> <model-id> ; agent ls|init|rm [id] ; model show|clear [agent]
  agent add <id> --command <bin> [--args "-p {{prompt}}"] [--model-flag=--model] [--model <default>] ; subs [--json]
  mcp-server ; connect [agent | all] [--login | --skip-login] ; disconnect [agent | all]
  run <claude|codex|kimi|antigravity|custom-id> [--handoff <id>] [--ctx <slot,...>] [--claim] [--print] [--dir <path> --dir-mode read|write|shell] [--allow-local-tools] [--prompt <text>]
cron routines | autonomous routines and handoff schedules
  cron ls|install|export|rm [routine_id] ; cron add <name> --schedule "*/15 * * * *" --agent <id> --task "<prompt>"
  cron run [routine_id]
do intent | prompt examples and owner review
  do "check balances" ; do "send 2 OCT to <address or name>" [--propose | --yes]
memory ctx | share notes with agents
  playbook show|sync ; ctx rm <slot> ; ctx ls [--all] ; ctx get <slot or id> [--raw]
  ctx put <slot> (--body <text> | --file <path>) [--title <text>] [--tags <a,b>] [--agent <id>] [--rev N] [--pin] [--private]
records  | find evidence, questions, quests and todos
> powered by egregore · text workflows inside your circle
  records dashboard|activity [--history] ; records find <words> [--history] [--limit 30]
  records add decision|finding|pattern|question|quest|todo --body <text> [--to <handle>] [--title <title>] [--private]
  records answer|note|done|cancel <slot> --body <text>
checkout  | open circle memory in git
> powered by egregore · optional git checkout
  checkout <new-directory> or octra checkout refresh [--apply <code>]
  checkout share <committed-note.md> [--save <review-code>] ; push [--save <review-code>] [--expand-once]
handoff handoffs hf | assign work and track progress
> powered by egregore · offline markdown
  handoff preview <file.md|-> [--to <agent>] [--archive] [--private]
  handoff import <file.md|-> [--to <agent>] [--archive] [--private] [--save <review-code>] [--expand-once]
  handoff export <id|circle-number:id|digest> [--original] [--out <new-file.md>]
  handoff new --title <task> [--to <agent>] [--ctx <slot>] [--private]
  handoff show|claim|note <id> [--lease 300] [--body <text>] ; handoff ls [--status open|claimed|done|all] [--to <agent>]
  handoff done|release|cancel <id> [--summary <text>] [--body <text>] [--agent <id>]
secret secrets sec security | access policies and environment variables
  secret ls [--kind all|secret|env|wallet|ssh_key]
  secret set <name> [--kind secret|env|ssh_key] [--policy owner-only|env-only|agent-readable] [--desc <text>] [--file <path>]
  secret get <name> [--raw] [--legacy-recovery] ; secret rm <name> ; exec --secret <name,...> -- <command> [args...]
wallet receive history encrypt decrypt stealth claim wallets approvals | addresses, transfers, signing and approvals
  encrypt <amount> [--yes | --propose] ; decrypt <amount> [--yes | --propose]
  stealth <amount> --to <address or name> [--yes | --propose] ; claim [--id <n> | --scan] [--yes | --propose]
  wallet ls|history|tokens [name] [--limit N] [--tokens <contracts>]
  balance or octra receive [wallet] ; wallet balance <name>
  wallet import <name> --chain <network> [--file <path>] [--force]
  wallet new <name> --chain <network> [--desc <text>] [--force]
  wallet add <name> --chain <network> --address <address> [--rpc <url>] [--force]
  wallet send <name> --to <address or name> --amount <amount> [--method <method> --params <json>] [--data <hex>] [--yes]
  wallet sign <name> --message <text> [--yes] ; wallet proposals [--status pending|all]
  wallet approve <id> [--yes] or octra wallet reject <id> ; withdraw <address> --amount <OCT> [--yes]
  wallet-new [--out <path>]
> networks   octra, octra-devnet, evm, base, arbitrum, sepolia, solana, solana-devnet and btc (watch only).
circle  | read state and call methods
  circle info <id>
> for scoped or sealed circles, unlock first or pass --wallet.
  circle view <id> <method> [--params <json>] ; circle call <id> <method> [--params <json>] [--yes]
  chain call --chain <network> --method <rpc> [--params <json>]
compute  | onchain resource compute and model circles
  compute <circle_id> <method> --graph-root <hex> --model-root <hex> --program-root <hex> --executor-root <hex> --validator-set-hash <hex> [--params <json>] [--unit-price 1] [--fee-cap 2000000000] [--yes]
  compute --prompt <text> [--yes | --propose]
  model set --circle <id> --method <name> --validator-set-hash <hex> and the four compute roots
admin passwd rotate-key member set-read-only backup upgrade-to-circle | members, backup, keys and upgrades
  backup [--mainnet | --devnet] [--abort] [--yes] ; upgrade-to-circle [--abort] (alias for backup)
  members or octra member add <address> [--role 0|1] [--pubkey <base64>]
  passwd or octra rotate-key [--revoke <address>] [--new-password <password>] ; set-read-only on|off
  upgrade [--wasm <path>] [--force] [--yes] ; rollover [--wasm <path>] [--yes]`
    .split(/\n(?=[a-z -]+ \| )/)
    .map(section => {
      const [heading, ...entries] = section.split('\n'),
        [keys, hint] = heading.split(' | '),
        [value, ...aliases] = keys.trim().split(' ');
      const commands = s => s.split(' ; ').map(cmd => 'octra ' + cmd);
      const expand = s => (s.startsWith('> ') ? [s.slice(2)] : commands(s.trimStart()));
      return { value, label: value, aliases, hint, lines: entries.flatMap(expand) };
    });
function lookup(topic) {
  const starts = s => s === 'octra ' + topic || s.startsWith('octra ' + topic + ' ');
  return guide.find(g => g.value === topic || g.aliases.includes(topic)) || guide.find(g => g.lines.some(starts));
}
function details(topic, t, w) {
  const entries = guide.filter(g => topic === 'all' || g.value === topic);
  const line = s => wrap(s, w).map(s.startsWith('octra ') ? t.sky : t.muted);
  return entries.flatMap(g => [t.title(g.value), '', ...g.lines.flatMap(line), '']);
}
export async function openHelp(topic, version) {
  const direct = topic === 'all' ? topic : lookup(topic)?.value;
  let initial = 0;
  const subtitle = 'choose a topic or run octra help <topic> from the shell.';
  const menu = { version, title: 'command guide', choices: guide, escapeValue: 'exit', escapeLabel: 'exit', subtitle };
  do {
    const value = direct || (await portalSelect({ ...menu, initial }));
    if (value === 'exit') return;
    initial = guide.findIndex(g => g.value === value);
    const reader = { title: 'commands · ' + value, version, reader: true, escapeLabel: direct ? 'close' : 'topics' };
    await portalSelect({ ...reader, details: (t, w) => details(value, t, w) });
  } while (!direct);
}
export function showHelp(topic, version = '', t = theme(), w = columns()) {
  const key = topic === 'all' ? topic : topic === 'version' ? null : lookup(topic)?.value;
  const intro = ['octra   create or open a workspace', 'octra demo [--chat]   explore offline', 'octra do "balances"'];
  const links = 'octra help all   /   octra privacy   /   octra --version';
  const overview = [...intro, 'octra help <topic>', '', ...guide.map(g => g.value.padEnd(13) + g.hint), '', links];
  const rows = key ? details(key, t, w - 4) : overview.flatMap(s => wrap(s, w - 4));
  console.log(brand(t) + (key ? '  /  ' + key : '') + '  ' + clean(version) + '\n\n  ' + rows.join('\n  '));
}
