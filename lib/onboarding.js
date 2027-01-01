import path from 'node:path';
import { killProcessGroup } from './fs-safe.js';
import { createIsolatedEmptyCwd, adapterAccessPolicy } from './access.js';
import { ValidationError } from './errors.js';
import { agentDisplayName } from './agent-names.js';
import { getAgentModel, modelCliArgs, parseProviderJsonOutput } from './models.js';
import { buildOctraDocsReference } from './octra-docs.js';
import { childEnvironment, runProcess } from './process-env.js';
const MAX_AGENT_OUTPUT_BYTES = 512 * 1024;
const EMBEDDED_HEX_KEY_RE = /(?:^|[^0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?:[0-9a-fA-F]{64})?(?![0-9a-fA-F])/;
const EMBEDDED_VAULT_RE = /\b(?:V2|PW1|PW2|W2|E2E3):[A-Za-z0-9+/=:-]{24,}/;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const OCTRA_B64_KEY_RE =
  /(?:^|[\s"'`({[:=,;])(?:[A-Za-z0-9+/]{43}=|[A-Za-z0-9+/]{86}==|(?=[A-Za-z0-9+/_-]*[+/_-])(?:[A-Za-z0-9+/_-]{43}|[A-Za-z0-9+/_-]{86}))(?=$|[\s"'`)\]}.,;!?])/;
const GENERATED_PASSPHRASE_RE =
  /(?:^|[\s"'`({[:=,;])[A-HJ-NP-Za-km-z2-9]{6}(?:-[A-HJ-NP-Za-km-z2-9]{6}){3}(?=$|[\s"'`)\]}.,;!?])/;
const LABELED_B64URL_KEY_RE =
  /\b(?:priv(?:ate)?(?:[_ -]?key)?|secret[_ -]?key|seed|key)["']?\s*[:=]\s*["']?(?:[A-Za-z0-9_-]{43,44}=?|[A-Za-z0-9_-]{86,88}={0,2})(?![A-Za-z0-9_-])/i;
const BASE58_KEY =
  /(?:^|[^1-9A-HJ-NP-Za-km-z])(?:[1-9A-HJ-NP-Za-km-z]{87,88}|[5KLC9c][1-9A-HJ-NP-Za-km-z]{50,51}|[xyzt]prv[1-9A-HJ-NP-Za-km-z]{107})(?![1-9A-HJ-NP-Za-km-z])/;
const ARRAY_KEY = /\[\s*(?:\d{1,3}\s*,\s*){31}(?:(?:\d{1,3}\s*,\s*){32})?\d{1,3}\s*\]/;
const NON_BIP39_WORDS = new Set(
  'the and for with from are was were been being does did has had would could should not your our their them its these those here than many most cannot onto dont cant wont doesnt didnt isnt arent whats thats heres theres octra woct mainnet devnet testnet ethereum solana eth oct evm erc cli tui rpc mcp api fees funds chains tokens coins wallets circles steps keys notes costs works needs wants hours days txs apps docs sending bridging swapping using trying working getting taking making doing going coming waiting paying buying selling checking funding creating joining backup restore password swaps bridged funded deployed unlocked locked synced metamask uniswap coinbase binance phantom etherscan routescan'.split(
    ' '
  )
);
const SIGNAL_CLEANUP = Symbol.for('octra.signalCleanup');
export function assertSafeOnboardingQuestion(question) {
  const s = String(question || '').trim();
  if (!s) return '';
  if (EMBEDDED_HEX_KEY_RE.test(s))
    throw new ValidationError('never paste a private key or 64-hex secret into an onboarding question');
  const blocked = [
    PEM_KEY_RE,
    EMBEDDED_VAULT_RE,
    GENERATED_PASSPHRASE_RE,
    OCTRA_B64_KEY_RE,
    LABELED_B64URL_KEY_RE,
    BASE58_KEY,
    ARRAY_KEY
  ];
  if (blocked.some(re => re.test(s)))
    throw new ValidationError('never paste a key, vault blob, or recovery secret into an onboarding question');
  let run = 0;
  for (const tok of s.toLowerCase().match(/[a-z]+/g) || []) {
    run = /^[a-z]{3,8}$/.test(tok) && !NON_BIP39_WORDS.has(tok) ? run + 1 : 0;
    if (run >= 12) throw new ValidationError('never paste a seed phrase into an onboarding question');
  }
  return s;
}
export function buildPreCirclePrompt(options = {}) {
  const { networkId = 'mainnet', octraAddress, minOct = '2', recommendedOct = '5', evmSummary, question } = options;
  const fallback = 'Walk me through funding my pending Octra wallet or bridging wOCT from Ethereum to OCT.';
  const cleanQuestion = assertSafeOnboardingQuestion(question || fallback).slice(0, 2000);
  const docsRef = buildOctraDocsReference({ networkId });
  const intro = 'Help the user complete Octra CLI onboarding BEFORE their Circle is deployed. Give short numbered steps.';
  const rules = 'Never ask for a private key, seed phrase or password. You cannot sign or broadcast transactions here.';
  const action = 'Explain the steps in Octra CLI or https://bridge.octra.org/.';
  const lines = [intro, rules, action, '', '## Current onboarding state (public info only)', '- network: ' + networkId];
  if (octraAddress) lines.push('- pending octra wallet: ' + octraAddress);
  lines.push(`- funding target: at least ${minOct} OCT (${recommendedOct} OCT recommended)`);
  if (evmSummary) lines.push('- checked ethereum wallet: ' + evmSummary);
  return [...lines, '', docsRef, '', '## User question', cleanQuestion].join('\n');
}
export async function runPreCircleAgentHelp({ agentId, timeoutMs = 90000, signal, spawnFn, ...info } = {}) {
  const id = `${agentId || ''}`.trim().toLowerCase();
  if (!['claude', 'codex', 'kimi', 'agy'].includes(id)) return { ok: false, error: 'unsupported onboarding agent: ' + id };
  if (signal?.aborted) return { ok: false, error: 'cancelled' };
  const [promptText, model] = [buildPreCirclePrompt(info), getAgentModel(id)];
  const args = modelCliArgs(id, model);
  if (id === 'claude') args.push('--tools', '', '--strict-mcp-config', '--disable-slash-commands');
  const json = id === 'claude' || id === 'agy';
  if (json) args.push('--output-format', 'json');
  if (id === 'codex') args.unshift('exec', '--skip-git-repo-check');
  if (id === 'kimi') args.push('--prompt=' + promptText);
  else {
    if (id !== 'codex') args.push('-p');
    args.push(promptText);
  }
  const { dir: emptyDir, cleanup } = createIsolatedEmptyCwd('octra-onboard-');
  const env = childEnvironment();
  for (const key of Object.keys(env)) if (/^(?:OCTRA_|ETHERSCAN_API_KEY$)/i.test(key)) delete env[key];
  const disabledSock = path.join(emptyDir, 'disabled.sock');
  const disabledHome = path.join(emptyDir, 'disabled-home');
  Object.assign(env, {
    OCTRA_SOCK: disabledSock,
    OCTRA_CLOUD_SOCK: disabledSock,
    OCTRA_HOME: disabledHome,
    OCTRA_CLOUD_HOME: disabledHome
  });
  let activeChild = null;
  const onExitCleanup = () => {
    try {
      killProcessGroup(activeChild?.pid, 'SIGKILL');
    } finally {
      cleanup();
    }
  };
  const onProcSignal = sig => {
    onExitCleanup();
    const list = process.listeners(sig);
    if (list.every(fn => fn[SIGNAL_CLEANUP]) && list[list.length - 1] === onProcSignal)
      process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143);
  };
  onProcSignal[SIGNAL_CLEANUP] = true;
  const watchedSignals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  process.once('exit', onExitCleanup);
  for (const s of watchedSignals) process.prependListener(s, onProcSignal);
  try {
    const [opts, timeoutMessage] = [{ cwd: emptyDir, env }, agentDisplayName(id) + ' timed out during onboarding help'];
    const controls = { signal, timeoutMs, timeoutMessage, maxBytes: MAX_AGENT_OUTPUT_BYTES, onChild: c => (activeChild = c) };
    const res = spawnFn
      ? await spawnFn(id, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
      : await runProcess(id, args, { ...opts, ...controls });
    if (res.signal) return { ok: false, error: agentDisplayName(id) + ' terminated by signal ' + res.signal };
    const parsed = json ? parseProviderJsonOutput(id, res.stdout, true) : { text: res.stdout?.trim() };
    if (res.code !== 0 || res.is_error || parsed.isError) {
      const detail = (res.stderr || '').trim() || parsed.text || agentDisplayName(id) + ' exited with code ' + res.code;
      return { ok: false, error: detail };
    }
    const sandboxed = adapterAccessPolicy(id).circleOnlySupported;
    return { ok: true, agent: id, model, sandboxed, text: parsed.text || '(empty reply)' };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    process.off('exit', onExitCleanup);
    for (const s of watchedSignals) process.off(s, onProcSignal);
    onExitCleanup();
  }
}
export { BRIDGE_SELECTORS, encodeBurnToOctra, decodeBurnToOctra, parseEvmPrivateKeyForOnboarding } from './bridge-abi.js';
export * from './bridge-exec.js';
