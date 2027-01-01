import { invalid, option, reviewOption, validator, wipeEvm } from './ui-helpers.js';
import { theme, screenActive, wrap, columns, clean, width, fit, pad, canDraw, promptPassword, readLine } from './terminal.js';
import { backToWelcome, portalInput, portalSelect, withSpinner, renderOctraEmblem, setupChoices, openPortal } from './portal.js';
import { ValidationError, errorMessage } from './errors.js';
import { createWorkspace, joinWorkspace } from './wizard-setup.js';
import { ensureStateDir } from './session.js';
import { assertSafeOnboardingQuestion, runPreCircleAgentHelp } from './onboarding.js';
import { inspectAllAgentsAsync, agentDisplayName, connectAgent } from './agents.js';
import { adapterAccessPolicy } from './access.js';
export const t = theme();
export function say(text, ink = s => s) {
  if (screenActive()) return;
  for (const line of wrap(text, Math.min(78, columns() - 4))) console.log('  ' + ink(line));
}
export const heading = text => (console.log(''), say(t.star + '  ' + text, t.title));
export const ok = text => say(t.tick + '  ' + text, t.mint);
export const rule = () => console.log('  ' + t.rule(Math.min(76, columns() - 4)) + '\n');
async function askText(question, def = '') {
  const suffix = (def ? ' ' + t.muted('[' + clean(def) + ']') : '') + ' ' + t.sky(t.arrow) + ' ';
  const compact = width(question) + width(suffix) + 12 > columns();
  if (compact) say(question);
  const answer = await readLine('  ' + (compact ? '' : question) + suffix);
  if (answer === null) throw new ValidationError('setup cancelled');
  return answer.trim() || def;
}
export async function askField(options) {
  const { interactive, mask = false, defaultValue = '', optional, validate, title } = options;
  const label = options.label || title;
  if (interactive) return portalInput({ ...options, allowBack: true });
  const ans = mask ? await promptPassword(label + ': ') : await askText(label, defaultValue);
  if (!ans && !optional) invalid(label + ' is required');
  const msg = validate?.(ans);
  if (msg) invalid(msg);
  return ans;
}
export async function chooseMenu(options) {
  const { interactive, title, subtitle, body = [], fields = [], choices = [], initial = 0 } = options;
  const opts = choices.filter(Boolean);
  if (interactive) {
    const exit = ['back', 'cancel', 'skip', 'pause'].find(v => opts.some(o => o.value === v));
    const escapeValue = exit || (opts.length === 1 && opts[0].value === 'continue' ? 'continue' : undefined);
    return portalSelect({ ...options, choices: opts, allowBack: true, escapeLabel: escapeValue || 'welcome', escapeValue });
  }
  heading(title);
  if (subtitle) say(subtitle, t.muted);
  for (const para of body) para ? say(para) : console.log('');
  if (fields.length) console.log('');
  for (const [k, v] of fields) if (v !== undefined && v !== null && v !== '') say(k + ': ' + v);
  console.log('');
  opts.forEach(({ label, hint }, i) =>
    say(`${i + 1}  ${label}${hint ? '  (' + hint + ')' : ''}`, i === initial ? t.title : undefined)
  );
  const answer = (await askText('choose', String(initial + 1))).toLowerCase();
  const match = c => String(c.value).toLowerCase() === answer || c.label.toLowerCase().startsWith(answer);
  const hit = opts[Number(answer) - 1] || opts.find(match);
  if (!hit) invalid('invalid choice, setup stopped');
  return hit.value;
}
export async function retrySetup(options, fn) {
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!options.interactive || err.code === 'OCTRA_WELCOME' || err.message === 'setup cancelled') throw err;
      const choices = [option('retry', 'try again'), option('back', 'return to welcome')];
      if ((await chooseMenu({ ...options, body: [errorMessage(err)], choices })) === 'back') throw backToWelcome();
    }
  }
}
export function privacyDisplayLabel(privacyClass) {
  const p = (privacyClass || '').toString().trim().toLowerCase();
  if (!['public', 'sealed', 'scoped', 'circle'].includes(p)) return 'privacy unverified';
  return (p === 'circle' ? p : p + ' circle') + ' · encrypted contents';
}
export const setupPrivacyNotes = [
  '1. this device encrypts notes, handoffs, secrets and vault keys before saving them to the circle.',
  '2. your address, circle ID and handle are public. others can see when you write, record counts and approximate sizes.',
  '3. solo circles use a password to protect the encrypted backup. choose --local-vault to keep that backup offchain.',
  '4. octra cannot recover your circle ID or password. save them separately and test your recovery file.'
];
export const privacyGuide = Object.entries({
  'your circle': 'records are encrypted locally with AES-256-GCM. HMAC hides slot and secret names.',
  'public activity': 'your address, circle ID, handle, timing, record counts and sizes can remain visible onchain.',
  'recovery & password': 'octra cannot recover your circle ID or password. keep the recovery file separate and test both.',
  'circle-only agents': 'local tools are off by default. review access before attaching a folder with /dir.',
  'shared context': 'chat stays here unless you enable paid /chat sync. providers see what you send. use /secret for keys.',
  'access policies': 'owner-only is the default. env-only supplies octra exec. agent-readable permits agent access.',
  signing: 'agents propose. you review the network, recipient and payload before signing.',
  'local session': 'closing leaves the session unlocked until timeout (30m default). use /lock or octra lock to end it.'
});
export function printPrivacyBriefing({ version = '' } = {}) {
  heading('octra / privacy' + (version ? '  v' + version : ''));
  for (const [name, detail] of privacyGuide) {
    console.log('');
    say(name, t.sky);
    say(detail);
  }
  console.log('');
}
async function chooseSetup(version) {
  const compact = columns() < 61 || (process.stdout.rows || 24) < 21;
  const subtitle = compact ? 'your agents and wallets' : 'your agents, wallets and shared memory';
  console.log(renderOctraEmblem({ version, subtitle, meta: compact ? '' : 'one encrypted circle on octra.' }).join('\n'));
  if (!compact) rule();
  const leftCol = Math.max(...setupChoices.map(([label], i) => width(i + 1 + '   ' + label))) + 3;
  for (const [i, [label, detail]] of setupChoices.entries()) {
    const left = t.sky(String(i + 1)) + '   ' + t.title(label);
    console.log('  ' + fit(compact ? left : pad(left, leftCol) + t.muted(detail), columns() - 3));
  }
  console.log('');
  say('creating a circle needs OCT. use devnet for test funds.', t.muted);
  if (!compact) say('agents start in circle-only mode. keep secrets in the vault.', t.muted);
  console.log('');
  return askText('choose', '1');
}
export async function runSetupWizard(options) {
  for (;;) {
    try {
      return await setup(options);
    } catch (err) {
      if (err.code !== 'OCTRA_WELCOME') throw err;
    }
  }
}
async function setup(options) {
  const { cloudCliPath, noShell = false, spawnDaemon, version = '', forceRepl = false, presetNetwork = '' } = options;
  const interactive = canDraw() && !forceRepl;
  const modeAns = interactive ? await openPortal({ mode: 'setup', version, network: presetNetwork }) : await chooseSetup(version);
  if (/^(3|demo|preview|explore)$/i.test(modeAns)) return null;
  const isJoin = /^(?:2$|[jr])/i.test(modeAns);
  if (!isJoin && !/^(1|create|new)$/i.test(modeAns)) invalid('choose 1, 2 or 3');
  ensureStateDir();
  const sessionEvm = { priv32: null, address: '', record: null };
  const wipeSessionEvm = () => wipeEvm(sessionEvm);
  process.once('exit', wipeSessionEvm);
  try {
    const context = wizCtx({ ...options, interactive, version, presetNetwork, sessionEvm });
    const client = isJoin ? await joinWorkspace(context) : await createWorkspace(context);
    await finishAgents({ client, interactive, version, cloudCliPath, noShell });
    if (spawnDaemon) {
      await withSpinner('opening your local session', { version, network: client.network }, () => spawnDaemon(client, 1800));
      ok('agent session open / locks after 30 minutes of inactivity');
    }
    return client;
  } finally {
    process.off('exit', wipeSessionEvm);
    wipeSessionEvm();
  }
}
export { verifyRpcNetwork, seedStarterContexts } from './wizard-finish.js';
function wizCtx(options) {
  const { interactive, version } = options;
  const ctx = { ...options, privacyDisplayLabel, setupPrivacyNotes, ok, say };
  const base = title => ({ interactive, version, title, network: ctx.net?.id || options.presetNetwork });
  ctx.step = (n, text) => (interactive ? 'setup · step ' + n + ' of 6 · ' + text : text);
  ctx.menu = (title, choices, fields = {}, subtitle = '', body = [], initial = 0) =>
    chooseMenu({ ...base(title), subtitle, body, fields: Object.entries(fields), choices, initial });
  ctx.ask = (title, extra = {}) => askField({ ...base(title), backToMenu: true, ...extra });
  ctx.secret = (title, extra = {}) => ctx.ask(title, { label: 'workspace password', ...extra, mask: true });
  ctx.run = (label, fn) => withSpinner(label, base(label), fn);
  ctx.retry = (title, fn) => retrySetup(base(title), fn);
  ctx.help = (...args) => fundingHelp(ctx, ...args);
  return ctx;
}
const availableAgents = async (run, label) =>
  (await run(label, inspectAllAgentsAsync)).filter(s => s.installed && s.authenticated);
async function fundingHelp({ menu, ask, run, net, version }, octraAddress, minOct, recommendedOct, evmSummary = '') {
  const networkId = net.id;
  const ready = await availableAgents(run, 'checking agents');
  const choices = [...ready.map(s => option(s.id, agentDisplayName(s.id))), option('back', 'back to funding')];
  const hint = ready.length ? 'review before sending' : 'no signed-in agents available';
  const agentId = await menu('ask an agent for setup help', choices, {}, hint);
  if (agentId === 'back') return;
  const validate = validator(v => (assertSafeOnboardingQuestion(v), v.length > 2000 ? 'use at most 2000 characters' : ''));
  const [subtitle, defaultValue] = ['never enter keys, passwords or recovery data.', 'how do i fund my wallet safely?'];
  const name = agentDisplayName(agentId);
  const question = await ask('question for ' + name, { subtitle, defaultValue, validate });
  if (!question) return;
  const limited = adapterAccessPolicy(agentId).circleOnlySupported;
  const choice = reviewOption('send', limited ? 'send question' : 'allow local tools and send once');
  const target = { question, network: networkId, 'octra address': octraAddress };
  const fields = { ...target, minimum: minOct, recommended: recommendedOct, 'ethereum wallet': evmSummary };
  const warning = limited ? 'built-in tools disabled.' : 'this agent can use local files and shell tools.';
  const askChoices = limited ? [choice, option('cancel', 'cancel')] : [option('cancel', 'cancel'), choice];
  const body = ['the provider receives these details and octra documentation.'];
  if ((await menu('ask ' + name + '?', askChoices, fields, warning, body)) !== 'send') return;
  const controller = new AbortController();
  const params = { agentId, networkId, octraAddress, minOct, recommendedOct, evmSummary, question, signal: controller.signal };
  const options = { version, network: networkId, onInterrupt: () => controller.abort() };
  const send = () => runPreCircleAgentHelp(params);
  const reply = await withSpinner('asking ' + agentId, options, send).catch(err => ({ error: errorMessage(err) }));
  const answer = (reply.ok ? reply.text : reply.error) || 'agent unavailable';
  await menu('setup help · ' + agentId, [option('back', 'back to funding')], {}, reply.model || '', [answer]);
}
async function finishAgents({ client, interactive, version, cloudCliPath, noShell }) {
  const ctx = wizCtx({ version, interactive, presetNetwork: client.network });
  const installed = await availableAgents(ctx.run, 'checking local agents').catch(err => (say(errorMessage(err)), []));
  const ready = installed.filter(s => !s.wired);
  const results = { 'circle ID': client.circleId };
  if (ready.length) {
    const hintOf = id => (adapterAccessPolicy(id).circleOnlySupported ? 'circle-only available' : 'requires local-tool consent');
    const all = ready.length > 1 && reviewOption('all', 'connect all signed-in agents');
    const items = ready.map(({ id }) => reviewOption(id, agentDisplayName(id), hintOf(id)));
    const choices = [all, ...items, option('skip', 'skip for now')];
    const id = await ctx.menu('connect agents (optional)', choices, {}, 'adds octra tools on this device. no agent runs now.');
    for (const agent of ready.filter(s => s.id === id || id === 'all')) {
      const connect = () => connectAgent(agent.id, { skipLogin: true, cloudCliPath });
      const r = await ctx.run('connecting ' + agent.id, connect).catch(err => ({ error: errorMessage(err) }));
      results[agent.id] = r.ok ? 'connected' : r.error;
    }
  }
  const hint = 'manage agents in tab 3. use octra lock to end your local session.';
  if (interactive)
    await ctx.menu('workspace ready', [option('continue', noShell ? 'finish setup' : 'open workspace')], results, hint);
  else for (const line of [...Object.entries(results).map(([k, v]) => k + ' · ' + v), hint]) say(line);
}
