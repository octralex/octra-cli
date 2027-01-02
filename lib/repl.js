import readline from 'node:readline';
import { theme, clean, wrap, columns, readLine } from './terminal.js';
import { ProtocolError, ValidationError, errorMessage } from './errors.js';
import { shutdownPvacWorkers } from './pvac-wasm.js';
import { pingSession } from './session.js';
import { matchesWorkspace } from './daemon-local.js';
import { brand, clearScreen } from './portal.js';
import { showHelp } from './cli-output.js';
import { dispatch } from '../cli/cmd-core.js';
import { words, parseFlags, validateCommand } from '../cli/parse.js';
export const style = theme();
function splitShellArgs(line) {
  const out = [];
  let [cur, started, quote] = ['', false, null];
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      started = true;
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur || started) {
        started = false;
        out.push(cur);
        cur = '';
      }
    } else cur += ch;
  }
  if (quote) throw new ValidationError('unterminated quote');
  if (cur || started) out.push(cur);
  return out;
}
export async function renderDashboard(client) {
  const limit = 100;
  const [status, contexts] = [client.getStatus(), client.listContexts({ limit })];
  const handoffs = client.listHandoffs({ status: 'open', limit });
  const secrets = client.listSecrets({ limit }).catch(err => ({ error: clean(errorMessage(err)) }));
  const ping = pingSession().catch(err => (err instanceof ProtocolError ? null : Promise.reject(err)));
  const [st, ctx, hf, vault, sess] = await Promise.all([status, contexts, handoffs, secrets, ping]);
  const t = theme();
  const count = (x, n) => n + (x.truncated ? '+' : '');
  const wallets = vault?.secrets?.filter(s => s.kind === 'wallet').length;
  const session = sess && matchesWorkspace(sess, client) ? 'agents unlocked' : 'shell only';
  const idRow = st.workspace_mode === 'local' ? 'workspace ' + st.workspace_id : 'circle   ' + st.circle_id;
  const facts = [idRow, 'owner    ' + st.address, 'session  ' + session];
  facts.push(count(ctx, ctx.contexts.length) + ' notes   ' + count(hf, hf.handoffs.length) + ' open handoffs');
  const summary = () => count(vault, wallets + 1) + ' wallets   ' + count(vault, vault.secrets.length - wallets) + ' secrets';
  facts.push(vault?.secrets ? summary() : 'vault unavailable: ' + vault.error);
  console.log(`\n${brand(t)}  ${clean(st.info?.name || st.handle)}  ${t.mint(clean(st.balance ?? '?') + ' OCT')}`);
  for (const row of facts) console.log(wrap(row, columns()).join('\n'));
  console.log(t.muted('help for commands   exit to leave') + '\n');
}
async function* shellInput() {
  if (!process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    try {
      yield* rl;
    } finally {
      rl.close();
    }
    return;
  }
  const history = [];
  for (;;) {
    const terminal = process.env.TERM !== 'dumb' && !!process.stdout.isTTY;
    const answer = await readLine(style.title('octra') + ' ' + style.sky(style.arrow) + ' ', { terminal, history: [...history] });
    if (answer === null) break;
    if (answer && !/--(?:key|password|value|new-password|token-secret|vault)\b/i.test(answer.replace(/["']/g, '')))
      history.unshift(answer);
    if (history.length > 50) history.pop();
    yield answer;
  }
}
export const parseMiniFlags = tokens => (({ pos, opts }) => ({ pos, opts }))(parseFlags(tokens));
const allowed = words`ctx handoff hf secret sec wallet chain do intent receive fund balance withdraw encrypt decrypt stealth claim run connect disconnect subs members passwd rotate-key status`;
export async function runClassicRepl({ client, cloudCliPath }) {
  await renderDashboard(client);
  try {
    for await (const line of shellInput()) {
      try {
        const tokens = splitShellArgs(line);
        if (!tokens.length) continue;
        const first = tokens[0].toLowerCase();
        if (['exit', 'quit', 'q'].includes(first)) break;
        if (first === 'clear') clearScreen();
        if (['dashboard', 'clear'].includes(first)) {
          await renderDashboard(client);
          continue;
        }
        if (first === 'help' || first === '?') {
          showHelp(tokens[1]);
          continue;
        }
        if (first === 'history') tokens.splice(0, 1, 'wallet', 'history');
        else tokens[0] = first;
        const args = parseFlags(tokens);
        const context = validateCommand(args);
        if (!allowed.has(context.cmd) || context.isAgentSubprocess)
          throw new ValidationError('unavailable in line mode: ' + context.cmd);
        if (args.opts.help || args.opts.h) showHelp(context.cmd);
        else await dispatch({ ...args, ...context, client, cloudCliPath });
      } catch (err) {
        const msg = errorMessage(err);
        console.error(style.rose('! ') + clean(msg));
        if (err?.tx_hash && !msg.includes(err.tx_hash))
          console.error(style.rose('! ') + 'tx_hash: ' + clean(err.tx_hash) + ' (verify before retrying)');
        if (!process.stdin.isTTY) process.exitCode = 1;
      }
    }
    if (process.stdin.isTTY) process.exitCode = 0;
  } finally {
    await shutdownPvacWorkers();
  }
}
