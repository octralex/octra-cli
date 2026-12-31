import { historyDetails } from './history.mjs';
import { brand, portalSelect } from './portal.mjs';
import { clean, columns, pad, theme, wrap } from './terminal.mjs';
import { agentName, agentState, chainName, encryptedBalanceLabel, handoffStatus, proposalTitle, reviewFields, tokenAmount } from './workspace.mjs';
import { fieldRows } from './view-parts.mjs';

const topics = {
  workspace: [
    'octra [--repl | --no-tui]',
    'octra demo [--chat]',
    'octra init [--devnet | --mainnet] [--privacy scoped|sealed|public] [--local-vault] [--rpc <url>] [--no-shell]',
    'octra deploy --wallet <file> [--name <name>] [--handle <owner>] [--privacy scoped|sealed|public] [--local-vault] [--recovery-out <path>]',
    'octra join --recovery <file.octra.json>',
    'octra join --circle <address> [--owner <verified-owner-address>] [--vault <V2:...>] [--handle <owner>]',
    'octra recovery export [--out <path>]',
    'octra recovery verify <file.octra.json>',
    'octra upgrade',
    'octra resume [--json]',
    'octra capacity [--json]',
    'octra unlock [--ttl 1800]',
    'octra status [--json]',
    'octra receive [wallet] [--json]',
    'octra clear',
    'octra reset-devices',
    'octra chat sync [status | enable [--cap <oct>] [--yes] | pause | resume | off | memory-only | cap <oct> | now] [--json]',
    'octra lock',
    'octra docs [sync | status | ls | search <q> | get <page> | circle <id|clear>] [--json]',
    'octra privacy',
    '',
    'recovery  octra cannot recover your circle ID or password. save your recovery file (.octra.json) separately from your password and test both.'
  ],
  agents: [
    'octra local detect|show|clear',
    'octra local set --model <name> [--url http://127.0.0.1:11434/v1] [--label <name>] [--max-rounds 0..16] [--token-secret <vault name>]',
    'octra model show',
    'octra model set <claude|codex|kimi|antigravity|custom-id> <model-id>',
    'octra model clear <agent>',
    'octra agent ls|init',
    'octra agent add <id> --command <bin> [--args "-p {{prompt}}"] [--model-flag --model] [--model <default>]',
    'octra agent rm <id>',
    'octra run local --prompt <text> [--ctx <slot,...>] [--json]',
    'octra run local --handoff <id> [--claim] [--prompt <text>] [--json]',
    'octra subs [--json]',
    'octra connect [agent | all] [--login | --skip-login]',
    'octra disconnect [agent | all]',
    'octra run <claude|codex|kimi|antigravity|custom-id> [--handoff <id>] [--ctx <slot,...>] [--claim] [--print] [--dir <path> --dir-mode read|write|shell] [--allow-local-tools] [--prompt <text>]',
    'octra mcp-server',
    '',
    'agents default to circle-only mode (unsupported agents block before dispatch until --allow-local-tools or /dir).',
    'home   left/right switches tabs at an empty prompt. up/down chooses an agent. ctrl+o expands chat and keeps your draft.',
    'copy   press ctrl+t to select text with the mouse. press again to scroll. use /copy for the last reply.',
    'chat   @ picks the speaker. ctrl+g previews the next message. /chat sync manages paid encrypted sync.',
    'ctrl+n or /clear clears this device instantly (0 OCT). /reset-devices writes a circle reset marker for all devices.'
  ],
  cron: [
    'octra cron ls',
    'octra cron add --template handoff-sweeper|balance-watch|circle-digest --agent <id>',
    'octra cron add <name> --schedule "*/15 * * * *" --agent <id> --task "<prompt>"',
    'octra cron run [routine_id]',
    'octra cron install',
    'octra cron export [routine_id]',
    'octra cron rm <routine_id>',
    '',
    'routines are stored encrypted in circle slot routines/schedule. export to VPS crontab or cloud routines for always-on runs.'
  ],
  do: [
    'octra do "check balances"',
    'octra do "send 2 OCT to <address or name>"',
    'octra do "send 0.01 ETH on base from <wallet> to <address>"',
    'octra do "send 0.1 SOL to <address>"',
    'octra do "view circle <id> get_meta"',
    'octra do "call circle <id> <method> [arguments]"',
    'octra do "sign with <wallet>: <message>"',
    'octra do "handoff to codex: <task>"',
    'octra do "remember <slot>: <note>"',
    '',
    'use --propose to queue a transfer or signature for owner review.',
    'use --yes only to approve signing without an interactive review.'
  ],
  memory: [
    'octra ctx ls [--all]',
    'octra ctx get <slot or id> [--raw]',
    'octra ctx put <slot> (--body <text> | --file <path>) [--title <text>] [--tags <a,b>] [--agent <id>] [--rev N] [--pin] [--private]',
    'octra ctx rm <slot>',
    'octra playbook show|sync',
    '',
    'a slot names a note, such as projects/app. pinning keeps a note at the top. use --private for a local-only note.'
  ],
  records: [
    'powered by egregore · text workflows inside your circle',
    'octra records dashboard|activity [--history]',
    'octra records find <words> [--history] [--limit 30]',
    'octra records add decision|finding|pattern|question|quest|todo --body <text> [--to <handle>] [--title <title>] [--private]',
    'octra records answer|note|done|cancel <slot> --body <text>',
    '',
    'questions require --to. answer a question, add a note to a quest or mark a quest or todo done. todos are hidden from cloud tools. other circle members can read them.',
    'use --file instead of --body to read a markdown file. review first, then repeat with --save <code> for a paid write. use --expand-once to allow one paid public circle rollover.',
    'use --history to search completed jobs and stored markdown on previous circles. reads can take time. citations use note names, original file hashes or circle number and handoff ID.'
  ],
  checkout: [
    'powered by egregore · optional git checkout',
    'octra checkout <new-directory>',
    'octra checkout refresh [--apply <review-code>]',
    'octra checkout share <committed-note.md> [--save <review-code>]',
    'octra push [--save <review-code>] [--expand-once]',
    'octra capacity',
    '',
    'a checkout writes readable shared markdown to a new private folder. one main branch per circle. your first checkout starts from circle records. later checkouts read the saved git branch.',
    'use git add and git commit locally. review with octra push before paying for storage. git stores all included commit history. use checkout share to send one note to agents, or handoff import to open a job.',
    'use octra checkout in a personal terminal. standalone git helpers require separate owner authorization.'
  ],
  handoff: [
    'powered by egregore · offline markdown',
    'octra handoff preview <file.md|-> [--to <agent>] [--archive] [--private]',
    'octra handoff import <file.md|-> [--to <agent>] [--archive] [--private] [--save <review-code>] [--expand-once]',
    'octra handoff export <id|circle-number:id|digest> [--original] [--out <new-file.md>]',
    'preview is free and works offline. saving writes to your circle. expansion authorizes one extra paid rollover if needed. export produces readable text.',
    '',
    'octra handoff ls [--status open|claimed|done|all] [--to <agent>]',
    'octra handoff show <id>',
    'octra handoff new --title <task> [--from <agent>] [--to <agent|any>] [--summary <text>] [--body <text>] [--ctx <slot>] [--priority normal] [--next "a|b"] [--refs "x,y"] [--private]',
    'octra handoff claim <id> [--lease 300] [--agent <id>] [--note <text>]',
    'octra handoff note <id> --body <text> [--agent <id>]',
    'octra handoff done|release|cancel <id> [--summary <text>] [--body <text>] [--agent <id>]'
  ],
  secret: [
    'octra secret ls [--kind all|secret|env|wallet|ssh_key]',
    'octra secret set <name> [--kind secret|env|ssh_key] [--policy owner-only|env-only|agent-readable] [--desc <text>] [--file <path>]',
    'octra secret get <name> [--raw]',
    'octra secret get <name-or-id> --legacy-recovery   private owner terminal only',
    'octra security   session, vault and recovery guidance',
    'octra secret rm <name>',
    'octra exec --secret <name,...> -- <command> [args...]',
    '',
    'omit the value to use a masked prompt. owner-only is the default.',
    'use env-only for subprocesses. agent-readable lets agents read the value.'
  ],
  wallet: [
    'octra balance',
    'octra encrypt | decrypt | stealth | claim',
    'octra wallet ls',
    'octra wallet balance <name>',
    'octra wallet history [name] [--limit 10]',
    'octra wallet tokens <name> [--tokens <contract,...>]',
    'octra wallet import <name> --chain <network> [--file <path>]',
    'octra wallet new <name> --chain <network> [--desc <text>]',
    'octra wallet add <name> --chain <network> --address <address> [--rpc <url>]',
    'octra wallet send <name> --to <address or name> --amount <amount> [--method <method> --params <json>] [--data <hex>] [--yes]',
    'octra wallet sign <name> --message <text>',
    'octra wallet proposals [--status pending|all]',
    'octra wallet approve|reject <id>',
    'octra withdraw <address> --amount <OCT>',
    'octra wallet-new [--out <path>]',
    '',
    'the primary wallet is named octra. import keys at the masked prompt.',
    'networks   octra, octra-devnet, evm, base, arbitrum, sepolia, solana, solana-devnet and btc (watch only).'
  ],
  circle: [
    'octra circle info <id>',
    'octra circle view <id> <method> [--params <json>]',
    'octra circle call <id> <method> [--params <json>]',
    'octra chain call --chain <network> --method <rpc> [--params <json>] [--wallet <name>]',
    '',
    'use --devnet, --mainnet or --rpc <url> to select an endpoint.',
    'a view reads state. a call signs a transaction.'
  ],
  compute: [
    'octra compute <circle_id> <method> --graph-root <hex> --model-root <hex> --program-root <hex> --executor-root <hex> [--params <json>] [--unit-price 1] [--fee-cap 2000000000] [--yes]',
    'octra compute --prompt <text> [--yes]',
    'octra model show',
    'octra model set --circle <id> --method <method> --graph-root <hex> --model-root <hex> --program-root <hex> --executor-root <hex> [--unit-price 1] [--fee-cap 2000000000] [--label <name>]',
    'octra model clear',
    '',
    'signs a metered resource compute quote, polls octra_circleComputeStatus, and verifies the validator quorum certificate.'
  ],
  admin: [
    'octra members',
    'octra member add <address> [--role 0|1] [--pubkey <base64>] [--label <text>]',
    'octra passwd',
    'octra rotate-key [--revoke <address>]',
    'octra set-read-only on|off',
    'octra upgrade [--wasm <path>]',
    'octra rollover [--wasm <path>]'
  ]
};

const aliases = {
  demo: 'workspace', shell: 'workspace', setup: 'workspace', privacy: 'workspace', fund: 'workspace', clear: 'workspace',
  'reset-devices': 'workspace', chat: 'workspace', recovery: 'workspace', resume: 'workspace',
  history: 'wallet', encrypt: 'wallet', decrypt: 'wallet', stealth: 'wallet', claim: 'wallet',
  intent: 'do', wallets: 'wallet', ctx: 'memory', handoffs: 'handoff', hf: 'handoff',
  secrets: 'secret', sec: 'secret', approvals: 'wallet', model: 'agents', agent: 'agents', routines: 'cron'
};
const guide = [
  ['workspace', 'setup, networks, unlock and status'],
  ['agents', 'connect, models, custom harnesses and launch'],
  ['cron', 'autonomous routines and handoff schedules'],
  ['do', 'prompt examples and owner review'],
  ['handoff', 'assign work and track progress'],
  ['checkout', 'open circle memory in git'],
  ['memory', 'share notes with agents'],
  ['records', 'find evidence, questions, quests and todos'],
  ['wallet', 'addresses, transfers, signing and approvals'],
  ['secret', 'access policies and environment variables'],
  ['circle', 'read state and call methods'],
  ['compute', 'onchain resource compute and model circles'],
  ['admin', 'members, keys and upgrades']
];
const helpGroup = topic => Object.hasOwn(topics, topic) ? topic : Object.hasOwn(aliases, topic) ? aliases[topic] :
    topic && Object.keys(topics).find(k => topics[k].some(s => s.split(' ')[1] === topic));

export async function openHelp(topic = '', version = '') {
  const direct = topic === 'all' ? topic : helpGroup(topic);
  const choices = guide.map(([value, hint]) => ({ value, label: value, hint }));
  let selected = 0;
  for (;;) {
    const group = direct || await portalSelect({
      title: 'command guide', version, choices, initial: selected, escapeValue: 'exit', escapeLabel: 'exit',
      subtitle: topic ? 'unknown topic. choose a section below.' : 'choose a topic or run octra help <topic> from the shell.'
    });
    if (group === 'exit') return;
    selected = choices.findIndex(o => o.value === group);
    await portalSelect({
      title: 'commands / ' + group, version, reader: true, escapeLabel: direct ? 'close' : 'topics',
      details(t, w) {
        const rows = [];
        for (const key of group === 'all' ? Object.keys(topics) : [group]) {
          if (group === 'all') rows.push(t.title(key));
          for (const text of topics[key]) {
            const command = text.startsWith('octra ');
            const prefix = command && w >= 40 ? 2 : 0;
            const wrapped = wrap(text, w - prefix);
            wrapped.forEach((line, i) => rows.push(command ? (i ? ' '.repeat(prefix) + t.muted(line) : t.sky(line)) : line));
          }
          if (group === 'all') rows.push('');
        }
        return rows;
      }
    });
    if (direct) return;
  }
}

export function showHelp(topic = '', version = '', t = theme(), w = columns()) {
  const out = [];
  const title = name => out.push('  ' + brand(t) + t.muted('  /  ' + clean(name)));
  const line = text => out.push(...wrap(text, w - 4).map(s => '  ' + s));
  const group = helpGroup(topic);
  if (group || topic === 'all') {
    for (const key of group ? [group] : Object.keys(topics)) {
      title(key); out.push('');
      for (const s of topics[key]) {
        if (!s.startsWith('octra ')) { line(s); continue; }
        wrap(s, w - 6).forEach((part, i) => out.push(i ? '    ' + t.muted(part) : '  ' + t.sky(part)));
      }
      out.push('');
    }
  } else {
    title('v' + version);
    if (topic) line('unknown help topic. choose a section below.');
    out.push('');
    const row = (label, text) => {
      const n = 22;
      if (w < 51) { out.push('  ' + t.sky(label)); line(text); return; }
      const desc = wrap(text, w - n - 3);
      desc.forEach((s, i) => out.push('  ' + t.sky(pad(i ? '' : label, n)) + s));
    };
    row('octra', 'create or open a workspace');
    row('octra demo', 'explore offline with sample data');
    row('octra demo --chat', 'try shared chat and switch agents');
    row('octra do "balances"', 'check balances across wallets');
    row('octra security', 'review session, vault and recovery guidance');
    row('octra receive', 'show the primary receiving address');
    row('octra local detect', 'find models running on this machine');
    row('octra lock', 'end the local agent session');
    out.push('', '  ' + t.title('octra help <topic>') + '  ' + t.rule(Math.min(44, w - 26)), '');
    for (const [name, hint] of guide) row(name, hint);
    out.push('');
    line('octra help all   /   octra privacy   /   octra --version');
  }
  console.log(out.map(s => s.trimEnd()).join('\n'));
}

export function printReview(p, output = process.stderr) {
  const t = theme(process.env, output.isTTY);
  const w = Math.min(92, (output.columns || 80) - 5);
  const title = p.kind === 'sign' ? 'review signature' : p.kind === 'compute' ? 'review compute quote' : 'review transaction';
  const rows = fieldRows(t, reviewFields(p), w);
  output.write('\n  ' + t.gold(t.star) + ' ' + t.title(title) + '\n\n  ' + rows.join('\n  ') + '\n\n');
}

export function agentRows(agents) {
  return agents.map(a => [agentName(a.id), [agentState(a), a.wired && (a.id === 'kimi' ? 'skill + CLI' : 'MCP'),
    a.authenticated && a.detail].filter(Boolean).join(' / ')]);
}

export function showTable(title, rows, t = theme(), w = columns()) {
  const lines = fieldRows(t, rows, Math.min(94, w - 4));
  const header = '  ' + t.iris(t.star) + ' ' + t.title(clean(title));
  console.log('\n' + header + '\n\n  ' + (lines.length ? lines.join('\n  ') : t.muted('nothing here yet')) + '\n');
}

function summary(data, command) {
  if (command === 'status') return ['workspace', [
    ['name', data.info?.name], ['circle', data.circle_id], ['owner', data.handle],
    ['address', data.address], ['public balance', data.balance == null ? 'unavailable' : data.balance + ' OCT'],
    ['encrypted balance', encryptedBalanceLabel(data)],
    ['key epoch', data.meta?.key_epoch], ['session', data.session_daemon ? 'unlocked' : 'direct'],
    ...agentRows(data.subscriptions || [])
  ]];
  if (data.chat_sync) return ['chat sync', [
    ['mode', data.mode],
    ...(data.badge ? [['status', data.badge]] : []),
    ...(data.paused != null ? [['paused', data.paused ? ('yes' + (data.pause_reason ? ' (' + data.pause_reason + ')' : '')) : 'no']] : []),
    ...(data.gen ? [['generation', String(data.gen).slice(0, 12)]] : []),
    ...(data.queued != null ? [['queued', String(data.queued)]] : []),
    ...(data.max_budget_ou != null ? [['budget', `${data.spent_ou || 0}/${data.max_budget_ou} OU`]] : []),
    ...(data.note ? [['note', data.note]] : [])
  ]];
  if (command === 'cron' && Array.isArray(data.routines)) return ['routines', [
    ...(data.runner_status ? [['runner', `${data.runner_status.label} (${data.runner_status.detail})`]] : []),
    ...data.routines.map(r => [
      r.name,
      [r.id, r.schedule + ' -> @' + r.agent, !r.enabled && 'paused', r.last_run && 'last ' + (r.last_status || 'run') + ' ' + r.last_run].filter(Boolean).join('  ')
    ])
  ]];
  if (command === 'recovery') return ['recovery file', [
    ['status', data.verified ? 'verified (read-only restore passed)' : 'exported'],
    ['file', data.file],
    ['network', data.network],
    ['circle', data.circle_id],
    ['handle', data.handle],
    ['owner', data.owner],
    ['privacy', data.privacy_class],
    ['password inside', data.contains_password === false ? 'no (keep password separate)' : '']
  ]];
  if (command === 'agent' && Array.isArray(data.agents)) return ['custom agents', data.agents.map(a => [a.id, `${a.label || a.id} / ${a.bin || ''}`])];
  if (command === 'claim' && Array.isArray(data.claimable)) return ['stealth claim', [
    ['scanned', String(data.scanned || 0)],
    ['claimable', String(data.claimable.length)],
    ...data.claimable.map(o => ['#' + o.id, `${o.amount} OCT (ep ${o.epoch ?? '?'})`]),
    ...(data.note ? [['note', data.note]] : [])
  ]];
  if (command === 'receive' || command === 'fund') return ['receive ' + (data.unit || 'OCT'), [
    ['wallet', data.wallet || 'octra'], ['network', chainName(data.network)], ['address', data.address],
    ['balance', data.balance == null ? '' : data.balance + ' OCT'],
    ['circle', data.circle_id], ['explorer', data.explorer], ['funding', data.docs?.send], ['bridge', data.docs?.bridging]
  ]];
  if (command === 'wallet' && Array.isArray(data.transactions)) {
    return ['transaction history', historyDetails(data, data)];
  }
  if (command === 'local' && data.runtimes) return ['local models', data.runtimes.flatMap(r =>
    r.models.map(model => [r.runtime, model + ' / ' + r.url]))];
  if (command === 'local' && 'configured' in data) {
    const spec = data.local_model;
    return ['local model', spec ? [
      ['model', spec.model], ['label', spec.label], ['endpoint', spec.url], ['tool rounds', String(spec.max_tool_rounds)],
      ['token secret', spec.token_secret]
    ] : [['status', 'not configured'], ['next', 'octra local detect']]];
  }
  if (command === 'local' && data.cleared) return ['local model', [['status', 'removed']]];
  if (command === 'lock') return ['session', [['state', data.locked ? 'locked' : data.note]]];
  if (command === 'unlock') return ['session', [['state', 'unlocked'], ['circle', data.circle_id], ['address', data.address], ['expires', data.expires_at && new Date(data.expires_at).toISOString()]]];
  if (data.intent && data.result) return summary(data.result, data.intent.action);
  if (data.proposal_id) return ['request #' + data.proposal_id, [['status', 'pending owner review'], ['wallet', data.wallet], ['network', chainName(data.chain)], ['next', 'open approvals in octra']]];
  if (data.proposal) return ['request #' + data.proposal.id + ' / ' + data.proposal.status, reviewFields(data.proposal)];
  if (Array.isArray(data.proposals)) return ['approvals', data.proposals.map(p => ['#' + p.id, [proposalTitle(p), agentName(p.agent), p.status].join(' / ')])];
  if (Array.isArray(data.balances)) return ['balances', data.balances.map(b => [b.name, b.error || b.balance + ' ' + b.unit])];
  if (data.balance != null && (data.unit || command === 'balance')) return [data.name || 'balance', [
    ['address', data.address], ['network', chainName(data.chain)], ['balance', data.balance + ' ' + (data.unit || 'OCT')]
  ]];
  if (Array.isArray(data.wallets)) return ['wallets', [data.primary_wallet, ...data.wallets].filter(Boolean)
    .flatMap(w => w.locked ? [[w.name, 'locked / run octra security']] : [[w.name, chainName(w.chain) + ' / ' + (w.is_primary ? 'primary' : w.has_signer === false ? 'watch only' : 'signer')], ['address', w.address]])];
  if (Array.isArray(data.contexts)) return ['memory', data.contexts.map(n => [n.slot || '#' + n.cid, n.locked ? 'locked' : n.title || n.slot])];
  if (Array.isArray(data.handoffs)) return ['handoffs', data.handoffs.map(h => ['#' + h.hid, [h.title, agentName(h.to_agent), handoffStatus(h)].filter(Boolean).join(' / ')])];
  if (Array.isArray(data.secrets)) return ['secrets', data.secrets.map(s => [s.name || '#' + s.sid, s.locked ? 'locked' : s.kind + ' / ' + s.policy])];
  if (Array.isArray(data.tokens)) return [data.unavailable_programs?.length ? 'partial token balances' : 'tokens', data.tokens.map(o => [o.symbol || o.mint || o.contract, tokenAmount(o)])];
  if (data.verified && data.certificate) return ['compute verified', [
    ['circle', data.circle_id], ['method', data.method_name], ['request ID', data.request_id],
    ['certificate', data.certificate.root],
    ['quorum', `${data.certificate.signer_count}/${data.certificate.selected_count} validators`],
    ['quote used', data.quote?.used], ['quote unused', data.quote?.unused],
    ['output', data.text]
  ]];
  if (command === 'model' && 'configured' in data) return ['models', [
    ...Object.entries(data.agent_models || {}).map(([k, v]) => [k, v || 'unset']),
    ...(data.configured ? [
      ['onchain preview', data.model.label || data.model.circle_id],
      ['method', data.model.method_name]
    ] : [])
  ]];
  if (data.tx_hash && ['wallet', 'withdraw', 'send', 'circle_call'].includes(command)) return ['transaction submitted', [
    ['wallet', data.name || data.wallet], ['network', chainName(data.chain)], ['to', data.to], ['address', data.address],
    ['amount', data.amount && data.amount + ' ' + (data.unit || '')], ['receipt', data.tx_hash]
  ]];
}

export function outputFor(command, opts) {
  return (data, asJson = false) => {
    if (process.stdout.isTTY && !opts.json && !opts.raw && data && typeof data === 'object' &&
        !['circle', 'chain', 'wallet-new'].includes(command)) {
      const table = summary(data, command);
      if (table) { showTable(...table); return; }
    }
    console.log(asJson || typeof data !== 'string' ? JSON.stringify(data, null, 2) : data);
  };
}
