import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { clean, holdScreen } from '../lib/terminal.js';
import { loadLocalConfig } from '../lib/session.js';
import { loadSettings } from '../lib/settings.js';
import { findWorkspace } from '../lib/workspace-registry.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import { isLocalWorkspaceId } from '../lib/local-store-format.js';
import { resolveEnvWorkspacePin } from '../lib/daemon-local.js';
import { resolveNetwork, NETWORKS } from '../lib/networks.js';
import { readPackageVersion, readWalletFile } from '../lib/fs-safe.js';
import { AuthError, CryptoError, ValidationError, errorMessage, parseJson } from '../lib/errors.js';
import { CIRCLE_RE } from '../lib/crypto-kdf.js';
import { AgentCloudClient } from '../lib/node-client.js';
import { invalid, reviewTitle } from '../lib/ui-helpers.js';
import { printReview } from '../lib/cli-output.js';
import { createInterface } from 'node:readline/promises';
import { reviewFields } from '../lib/workspace.js';
import { fieldRows } from '../lib/screen-layout.js';
import { portalInput, startInlineSpinner, withSpinner, promptPassword } from '../lib/portal.js';
import { Rpc, Signer } from '../lib/rpc.js';
import { parseComputeModelConfig, buildModelPromptParams, validateComputeSpec } from '../lib/compute.js';
export const cliPath = fileURLToPath(new URL('./cloud.js', import.meta.url));
export const words = text => new Set(String(text).split(' '));
export const caller = () => process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT || 'cli';
export const vaultOptions = opts => ({ localVault: !!opts['local-vault'], includeOwnerWrap: !!opts['with-member-key'] });
export const warn = message => console.error(clean(message));
export { parseList } from '../lib/ui-helpers.js';
export function printRecord(result, opts, field) {
  if (!result) process.exitCode = 1;
  if (result && opts.raw) process.stdout.write(result[field] + '\n');
  else return result || null;
}
export const readVersion = readPackageVersion;
export const suppliedPassword = opts =>
  (typeof opts.password === 'string' && opts.password) || process.env.OCTRA_PASSWORD || process.env.OCTRA_CLOUD_PASSWORD;
export function resolvePassword(opts, label = 'workspace password: ') {
  const password = suppliedPassword(opts);
  delete process.env.OCTRA_PASSWORD;
  delete process.env.OCTRA_CLOUD_PASSWORD;
  return password || commandSecret(label);
}
export const loadWalletOpt = opts => (opts.wallet ? readWalletFile(opts.wallet, opts.account) : null);
export function requestedNetwork(opts) {
  const flag = String(opts.network || '')
    .trim()
    .toLowerCase();
  const picked = [opts.mainnet && 'mainnet', opts.devnet && 'devnet', flag].filter(Boolean);
  if (new Set(picked).size > 1) invalid('conflicting network flags: choose only one of --mainnet, --devnet, or --network');
  if (flag && flag !== 'mainnet' && flag !== 'devnet' && !(flag === 'custom' && requestRpc(opts)))
    invalid(`unknown network "${opts.network}" (expected devnet or mainnet)`);
  return picked[0] || '';
}
export const envNetwork = () => {
  const raw = String(process.env.OCTRA_NETWORK || '')
    .trim()
    .toLowerCase();
  if (!raw) return '';
  if (raw !== 'mainnet' && raw !== 'devnet') invalid('invalid OCTRA_NETWORK: use mainnet or devnet');
  return raw;
};
export const requestRpc = opts => opts.rpc || process.env.OCTRA_RPC || process.env.OCTRA_CLOUD_RPC || '';
export function resolveWorkspace(opts = {}) {
  const cfg = loadLocalConfig();
  const settings = loadSettings({ migrate: false });
  const envPin = resolveEnvWorkspacePin(process.env);
  const explicitWs = String(opts.workspace || '').trim();
  const explicitCircle = String(opts.circle || '').trim();
  const requestedId = explicitWs || explicitCircle || envPin || '';
  const entry = requestedId
    ? findWorkspace(requestedId)
    : cfg.workspace_mode === 'local'
      ? findWorkspace(cfg.workspace_id)
      : findWorkspace(cfg.circle_id || cfg.workspace_id || '');
  if (requestedId && !entry && !isLocalWorkspaceId(requestedId) && !CIRCLE_RE.test(requestedId))
    invalid(`workspace "${requestedId}" not found (run "octra workspace ls")`);
  const isLocalReq =
    isLocalWorkspaceId(requestedId) ||
    (!explicitCircle && entry?.workspace_mode === 'local') ||
    (!requestedId && cfg.workspace_mode === 'local' && isLocalWorkspaceId(cfg.workspace_id));
  const workspaceMode = isLocalReq ? 'local' : 'circle';
  const defaultNet = settings.default_network || 'mainnet';
  const [explicitNet, envNet] = [requestedNetwork(opts), envNetwork()];
  let [netName, rpcUrl] = [explicitNet || envNet, requestRpc(opts)];
  if (workspaceMode === 'local') {
    const workspaceId = isLocalWorkspaceId(requestedId)
      ? requestedId
      : entry?.workspace_id || (requestedId ? '' : cfg.workspace_id || '');
    const useCfg = !requestedId || (!entry && cfg.workspace_mode === 'local' && cfg.workspace_id === workspaceId);
    const storedNet = entry?.network || (useCfg ? cfg.network : '') || '';
    const storedRpc = entry?.rpc_url || (useCfg ? cfg.rpc_url : '') || '';
    const hasExplicitRpc = Boolean(rpcUrl);
    if (!rpcUrl && netName) rpcUrl = resolveNetwork({ network: netName }).rpc_url;
    if (!rpcUrl) rpcUrl = storedRpc || resolveNetwork({ network: storedNet || defaultNet }).rpc_url;
    if (!netName)
      netName =
        ((rpcUrl === storedRpc || (!hasExplicitRpc && !storedRpc)) && (storedNet || defaultNet)) || resolveNetwork({ rpcUrl }).id;
    const net = resolveNetwork({ network: netName, rpcUrl });
    const workspaceName = entry?.workspace_name || (useCfg ? cfg.workspace_name || cfg.cloud_name : '') || '';
    const handle = opts.handle || entry?.handle || (useCfg ? cfg.handle : '') || '';
    return {
      cfg,
      entry,
      workspaceMode: 'local',
      workspaceId,
      workspaceName,
      network: net.id,
      rpcUrl,
      net,
      circleId: null,
      handle
    };
  }
  const circleId =
    entry?.circle_id ||
    explicitCircle ||
    (CIRCLE_RE.test(requestedId) ? requestedId : '') ||
    (requestedId ? '' : cfg.circle_id || '');
  const useCfg = !requestedId || (!entry && Boolean(circleId) && cfg.circle_id === circleId);
  const storedRpc = entry?.rpc_url || (useCfg ? cfg.rpc_url : '') || '';
  const storedNet = entry?.network || (useCfg ? cfg.network : '') || '';
  const hasExplicitRpc = Boolean(rpcUrl);
  if (!rpcUrl && netName) rpcUrl = resolveNetwork({ network: netName }).rpc_url;
  if (!rpcUrl)
    rpcUrl =
      storedRpc || (storedNet && NETWORKS[storedNet]?.rpc_url) || NETWORKS[defaultNet]?.rpc_url || NETWORKS.mainnet.rpc_url;
  if (!netName)
    netName = ((rpcUrl === storedRpc || (!hasExplicitRpc && !storedRpc)) && storedNet) || resolveNetwork({ rpcUrl }).id;
  const net = resolveNetwork({ network: netName, rpcUrl });
  const workspaceName = entry?.workspace_name || (useCfg ? cfg.workspace_name || cfg.cloud_name : '') || '';
  const handle = opts.handle || entry?.handle || (useCfg ? cfg.handle : '') || '';
  return {
    cfg,
    entry,
    workspaceMode: 'circle',
    workspaceId: circleId,
    workspaceName,
    network: netName,
    rpcUrl,
    net,
    circleId,
    handle
  };
}
export const resolveTarget = resolveWorkspace;
export async function getUnlockedClient(opts, promptLabel, target = resolveWorkspace(opts), supplied) {
  const { cfg, entry, workspaceMode, workspaceId, rpcUrl, network, circleId, handle } = target;
  if (workspaceMode === 'local') {
    if (!isLocalWorkspaceId(workspaceId)) invalid('no local workspace configured (run "octra init --local")');
    if (entry?.migrated_circle_id)
      invalid(
        `local workspace "${entry.workspace_name}" was graduated to Circle ${entry.migrated_circle_id}. switch with "octra workspace use ${entry.migrated_circle_id}"`
      );
    const password = supplied ?? (await resolvePassword(opts, promptLabel));
    return LocalWorkspaceClient.unlock({ workspaceId, password, network, rpcUrl });
  }
  if (!CIRCLE_RE.test(circleId)) invalid('no workspace configured (run "octra init" or "octra join --circle <oct...>")');
  const storedVault = entry?.circle_id === circleId ? entry.vault_v2 || '' : cfg.circle_id === circleId ? cfg.vault_v2 || '' : '';
  const [wallet, vaultV2] = [loadWalletOpt(opts), opts.vault || storedVault];
  const password = supplied ?? (wallet && opts['no-password'] ? '' : await resolvePassword(opts, promptLabel));
  const ownerAddress =
    opts.owner || (entry?.circle_id === circleId ? entry.owner : cfg.circle_id === circleId ? cfg.owner : '') || '';
  try {
    return await AgentCloudClient.unlock({ rpcUrl, network, circleId, password, wallet, vaultV2, handle, ownerAddress });
  } catch (err) {
    if (!vaultV2 || opts.vault || wallet || !(err instanceof AuthError || err instanceof CryptoError)) throw err;
    return AgentCloudClient.unlock({ rpcUrl, network, circleId, password, wallet: null, vaultV2: '', handle, ownerAddress });
  }
}
const blockedCmd = words`setup clear shell run wallet-new records checkout push capacity _daemon connect disconnect lock init deploy join unlock recovery exec passwd rotate-key upgrade set-read-only rollover reset-devices chat config workspace backup upgrade-to-circle`;
export const markdown = ['preview', 'import', 'export'];
export function validateCommand({ pos, opts }) {
  const cmd = pos[0] || (opts.version || opts.v ? 'version' : opts.help || opts.h ? 'help' : 'shell');
  const earlyAgent = Boolean(process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT || opts['as-agent']);
  if (earlyAgent) {
    const sub = (pos[1] || '').trim().toLowerCase();
    const [changes, model] = [
      ['add', 'rm', 'remove', 'delete'],
      ['set', 'clear', 'unset', 'rm']
    ];
    const restricted = {
      agent: changes,
      local: model,
      model,
      cron: ['run', ...changes, 'install'],
      hf: markdown,
      handoff: markdown
    };
    const docs =
      (sub === 'circle' && Boolean(pos.slice(2).join(' ').trim())) ||
      (['sync', 'refresh'].includes(sub) && (opts.circle || opts.rpc));
    if (blockedCmd.has(cmd) || opts.out !== undefined || (cmd === 'docs' ? docs : restricted[cmd]?.includes?.(sub)))
      throw new AuthError(`command "${cmd}${sub ? ' ' + sub : ''}" requires the owner terminal`);
  }
  const context = { cmd, isAgentSubprocess: earlyAgent, forceRepl: Boolean(opts.repl || opts['no-tui']) };
  if (opts.help || opts.h) return context;
  const [sub, handoff] = [pos[1], ['hf', 'handoff'].includes(cmd)];
  const walletSpend = sub === 'approve' || (['send', 'sign'].includes(sub) && !opts.propose);
  const privAmt = pos.slice(1).some(s => /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)) || opts.amount !== undefined;
  const privSpend =
    !opts.propose &&
    ((['encrypt', 'decrypt', 'stealth'].includes(cmd) && (privAmt || opts.refresh)) ||
      (cmd === 'claim' && !opts.scan && (opts.id !== undefined || pos[1] !== undefined)));
  const spending = ['withdraw', 'rollover'].includes(cmd) || (cmd === 'compute' && !opts.propose) || privSpend;
  const review =
    (cmd === 'circle' && sub === 'call') || (cmd === 'cron' && sub === 'install') || (cmd === 'wallet' && walletSpend);
  if (!opts.yes && (spending || review)) requireInteractive();
  for (const [k, v] of Object.entries(opts)) if (!BOOL_FLAGS.has(k)) requireStringOpt(v, '--' + k);
  if (['passwd', 'rotate-key'].includes(cmd) && opts['new-password'] !== undefined && opts['new-password'].length < 12)
    invalid('--new-password requires a value of at least 12 characters');
  parseRevisionOpt(opts);
  if (opts.role !== undefined && !['0', '1'].includes(opts.role)) invalid('--role expects 0 or 1');
  if (opts['from-epoch'] !== undefined) integer(opts['from-epoch'], '--from-epoch', 0);
  if (cmd === 'claim') {
    if (opts.id !== undefined) parsePosIntOpt(String(opts.id).replace(/^#/, ''), '--id');
    if (pos[1] !== undefined) parsePosIntOpt(String(pos[1]).replace(/^#/, ''), 'output ID');
  }
  for (const key of ['limit', 'lease', 'ttl', 'handoff', 'context-window', ...(cmd === 'docs' ? [] : ['page'])])
    if (opts[key] !== undefined) parsePosIntOpt(opts[key], '--' + key);
  if (opts.params !== undefined) parseJsonParamsOpt(opts);
  const usesId = handoff && ['show', 'get', 'claim', 'note', 'done', 'release', 'cancel'].includes(sub);
  if (usesId || (cmd === 'wallet' && ['approve', 'reject'].includes(sub))) parsePosIntOpt(pos[2], 'ID');
  const records = ['get', 'show', 'put', 'set', 'archive', 'rm'];
  const wallet = ['new', 'add', 'import', 'balance', 'bal', 'tokens', 'sign', 'send'];
  const needsName = { ctx: records, secret: records, sec: records, member: ['add'], wallet, cron: ['rm', 'remove', 'delete'] };
  if (cmd === 'agent' && ['add', 'rm', 'remove'].includes(pos[1])) requireStringOpt(pos[2] || opts.id, 'agent ID');
  if (handoff && sub === 'export') requireStringOpt(pos[2], 'handoff ID');
  if (needsName[cmd]?.includes?.(pos[1])) requireStringOpt(pos[2], 'name or ID');
  return context;
}
const BOOL_FLAGS = words`devnet mainnet json raw pin all archive claim print private allow-insecure allow-local-tools original expand-once history retry-unknown login skip-login unlock no-unlock no-password watch-only force as-agent local-vault with-member-key legacy-recovery help h version v repl no-tui no-shell demo chat yes propose refresh scan local delete-local-store force-lock state abort`;
const computeFields =
  'graph_root model_root program_root executor_root unit_price fee_cap fuel_limit guest_bytes memory_bytes'.split(' ');
export function computeOptions(opts, saved = {}) {
  const fields = {};
  for (const k of computeFields) fields[k] = opts[k.replaceAll('_', '-')] ?? saved?.[k];
  fields.max_output_bytes = opts['max-output'] ?? saved?.max_output_bytes;
  fields.expected_validator_set_hash = opts['validator-set-hash'] || saved?.expected_validator_set_hash || '';
  return fields;
}
export function dispatchSub(command, handlers) {
  if (!Object.hasOwn(handlers, command)) invalid('unknown subcommand: ' + command);
  return handlers[command]();
}
export const beginPrompts = (grouped, version) => (prompts = { grouped, version });
export let prompts;
export function finishPrompts() {
  prompts?.spinner?.stop();
  prompts?.release?.();
  if (prompts) prompts.spinner = prompts.release = null;
}
async function commandInput(options) {
  if (prompts.grouped && !prompts.release) prompts.release = holdScreen();
  prompts.spinner?.stop();
  try {
    const answer = await portalInput({ version: prompts.version, ...options });
    if (prompts.release && (!options.review || answer.trim()))
      prompts.spinner = startInlineSpinner('working', { version: prompts.version, title: options.title });
    return answer;
  } catch (err) {
    if (err.message === 'setup cancelled') invalid('cancelled');
    throw err;
  }
}
export async function commandSecret(label) {
  if (!prompts) return promptPassword(label);
  return commandInput({ title: label.trimEnd().replace(/:$/, ''), label: 'hidden input', mask: true, exact: true });
}
export function secretInput({ file }, value, label, trim = false) {
  if (!file) return value ?? commandSecret(label);
  const text = fs.readFileSync(file, 'utf8');
  return trim ? text.trim() : text;
}
export const requireInteractive = () => {
  if (!process.stdin.isTTY) throw new AuthError('non-interactive approval requires an explicit --yes');
};
async function requestAnswer({ title, body = [], fields = [], action, word = 'YES', request }) {
  const prompt = 'type ' + word + ' to ' + action;
  if (prompts) {
    const rows = request && reviewFields(request);
    const details = rows ? (t, w, breaks) => fieldRows(t, rows, w, breaks) : undefined;
    const input = { label: 'type ' + word, optional: true, exact: true, review: true };
    return commandInput({ title, subtitle: prompt + ' or leave blank to cancel.', body, fields, details, ...input });
  }
  if (request) printReview(request);
  else {
    console.error('  ' + clean(title));
    for (const line of body) console.error('  ' + clean(line));
    for (const [k, v] of fields) console.error('  ' + clean(k) + '  ' + clean(v));
  }
  requireInteractive();
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return rl.question('  ' + prompt + ' or enter to cancel > ').finally(() => rl.close());
}
export async function confirm(options) {
  const answer = await requestAnswer(options);
  const accepted =
    options.word === 'RECOVER' ? answer === 'RECOVER' : (options.word === 'yes' ? /^y(es)?$/i : /^yes$/i).test(answer.trim());
  if (!accepted) throw new ValidationError('cancelled');
}
export function review(request) {
  const { kind } = request;
  const action =
    kind === 'sign'
      ? 'sign this message'
      : kind === 'compute'
        ? 'sign compute quote and run'
        : kind === 'privacy'
          ? 'generate PVAC proof and submit'
          : 'sign and send';
  return confirm({ title: reviewTitle(kind), action, request });
}
export function parseFlags(argv, flags = BOOL_FLAGS) {
  const [pos, opts] = [[], {}];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') return { pos, opts, passthrough: argv.slice(i + 1) };
    if (a === '-v' || a === '-h') opts[a[1]] = true;
    else if (!a.startsWith('--')) pos.push(a);
    else {
      const [key, ...vals] = a.slice(2).split('=');
      if (!key || key === '__proto__') invalid('invalid flag');
      const v = vals.join('=');
      if (flags.has(key)) {
        if (vals.length && !['true', 'false'].includes(v)) invalid('--' + key + ' expects true or false');
        opts[key] = !vals.length || v === 'true';
      } else opts[key] = vals.length ? v : argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    }
  }
  return { pos, opts, passthrough: [] };
}
export const parseArgs = parseFlags;
export function requireStringOpt(value, label) {
  if (typeof value !== 'string' || !value.trim()) invalid(label + ' requires a value');
  return value;
}
function integer(v, label, min) {
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) < min) invalid(label + ' requires an integer >= ' + min);
  return Number(v);
}
export const parsePosIntOpt = (v, label) => integer(v, label, 1);
export const parseRevisionOpt = opts => (opts.rev === undefined ? null : integer(opts.rev, '--rev', 0));
export const parseJsonParamsOpt = ({ params = '[]' }) =>
  parseJson(requireStringOpt(params, '--params'), '--params requires valid JSON', ValidationError);
export async function circle({ pos, opts, activeSock, session }) {
  const [sub, circleId] = [pos[1], pos[2] || opts.circle || ''];
  if (!CIRCLE_RE.test(circleId)) invalid("usage: octra circle <info|view|call> <circle_id> [method] [--params '[...]']");
  const { cfg, rpcUrl } = resolveTarget(opts);
  if (!['info', 'call', 'view'].includes(sub)) invalid('unknown circle command');
  const method = sub === 'info' ? '' : requireStringOpt(pos[3] || opts.method, 'method');
  const params = [].concat(parseJsonParamsOpt(opts));
  if (sub === 'call') {
    const client = await getUnlockedClient(opts);
    if (!opts.yes)
      await review({ kind: 'tx', ...(await client.prepareWalletTx({ name: 'octra', to: circleId, method, params })) });
    return client.signer.circleCall(circleId, method, params);
  }
  const read = (rpc, signer) => (method ? rpc.viewJson(circleId, method, params, signer) : rpc.circleInfo(circleId, signer));
  const rpc = new Rpc(rpcUrl);
  try {
    return await read(rpc, null);
  } catch (plainErr) {
    const reason = errorMessage(plainErr).replace(/^circle_view [^:]+: /, '');
    const required = /\b(auth(?:entication|orization)?|signature|signed (?:views?|reads?|request)) (?:is )?required\b/i;
    const needs =
      /\brequires? (?:a )?(?:signed (?:views?|reads?|request)|auth(?:entication|orization)?)\b|unauthori[sz]ed|circle_view_auth/i;
    if (!(plainErr instanceof AuthError || required.test(reason) || needs.test(reason))) throw plainErr;
    if (activeSock && activeSock.rpc_url === rpcUrl)
      return session(method ? 'circle_view' : 'circle_info', method ? { circleId, method, params } : { circleId });
    if (opts.wallet) return read(rpc, new Signer(rpc, loadWalletOpt(opts)));
    if (suppliedPassword(opts) || cfg.circle_id === circleId || opts.vault) {
      const client = await getUnlockedClient({ ...opts, circle: opts.circle || cfg.circle_id || circleId });
      return read(client.rpc, client.signer);
    } else
      throw new AuthError(reason + ' (for scoped or sealed circles, run "octra unlock" or pass --wallet)', { cause: plainErr });
  }
}
export async function compute({ pos, opts, activeSock, unlockDirect, propose }) {
  const [savedModel, firstArg] = [parseComputeModelConfig(loadSettings().compute_model), pos[1] || ''];
  const hasCirclePos = CIRCLE_RE.test(firstArg);
  const circle_id = opts.circle || (hasCirclePos ? firstArg : savedModel?.circle_id || '');
  const method_name = opts.method || (hasCirclePos ? pos[2] : '') || savedModel?.method_name || '';
  const promptText =
    typeof opts.prompt === 'string' ? opts.prompt : !hasCirclePos && pos.length > 1 ? pos.slice(1).join(' ') : '';
  const params_json = opts.params ?? (promptText ? buildModelPromptParams(promptText, savedModel?.params_template || '') : '[]');
  if (!circle_id || !method_name) invalid('provide circle, method, roots and --validator-set-hash (octra help compute)');
  const spec = validateComputeSpec({ circle_id, method_name, params_json, ...computeOptions(opts, savedModel) });
  if (activeSock) {
    const reason = opts.reason || (promptText ? `compute prompt: ${promptText.slice(0, 80)}` : `compute ${spec.method_name}`);
    return propose('compute_propose', { ...spec, agent: opts.agent || 'cli', reason });
  }
  if (opts.propose) invalid('run octra unlock before queuing a request', AuthError);
  const client = await unlockDirect();
  const { chain, address } = client.primaryOctraWalletMeta();
  if (!opts.yes) await review({ kind: 'compute', wallet: 'octra', chain, address, prepared: spec });
  prompts?.spinner?.stop();
  const run = spin => client.executeResourceCompute(spec, { onStatus: s => s?.detail && spin?.update(s.detail) });
  return withSpinner('running resource compute', {}, run, !opts.json && !opts.raw && Boolean(process.stderr.isTTY));
}
