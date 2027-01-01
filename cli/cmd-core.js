import * as cli from './parse.js';
import * as sessionApi from '../lib/session.js';
import { privacyGuide, printPrivacyBriefing, verifyRpcNetwork, seedStarterContexts } from '../lib/wizard.js';
import * as helpers from '../lib/ui-helpers.js';
import { portalSelect } from '../lib/portal.js';
import { readWasmBytes } from '../lib/fs-safe.js';
import { errorMessage, ProtocolError, AuthError } from '../lib/errors.js';
import { isOutdatedCircleVersion } from '../lib/agent-names.js';
import { AgentCloudClient } from '../lib/client.js';
import { inspectAllAgentsAsync } from '../lib/agents.js';
import * as connection from './connection.js';
import { resolvePrivacyForNetwork, Rpc, normalizePrivacyClass } from '../lib/rpc.js';
import * as recoveryApi from '../lib/recovery.js';
import { resolveNetwork } from '../lib/networks.js';
import { CIRCLE_RE } from '../lib/crypto-kdf.js';
import { buildAgentsPlaybook, AGENTS_PLAYBOOK_SLOT } from '../lib/playbook.js';
import { buildOctraDocsReference, OCTRA_BRIDGE_CONTRACTS, OCTRA_DOCS_URLS } from '../lib/octra-docs.js';
import { syncOctraDocs, getDocsCacheStatus, listCachedDocs, queryDocsCache } from '../lib/docs-sync.js';
import * as work from './cmd-work.js';
import * as agents from './cmd-agents.js';
import { outputFor } from '../lib/cli-output.js';
import { clean } from '../lib/terminal.js';
import { markdownCommand } from './cmd-records.js';
const ttyText = text => (process.stdout.isTTY ? clean(text, true) : text);
async function lock({ opts }) {
  const [sock, legacy] = [sessionApi.activeSocketPath(), sessionApi.legacySocketPath()];
  const token = async p => {
    if (process.env.OCTRA_OWNER_TOKEN) return process.env.OCTRA_OWNER_TOKEN;
    const target = { ...opts, circle: opts.circle || p.circle_id, rpc: opts.rpc || p.rpc_url };
    return sessionApi.ownerSessionToken(await cli.getUnlockedClient(target), p);
  };
  const legacyFailure = legacy && legacy !== sock && (await connection.lockLegacy(legacy, token).then(() => null, errorMessage));
  const { result } = await connection.lockSession(sock, token);
  if (legacyFailure) throw new ProtocolError('legacy session lock failed: ' + legacyFailure);
  return result;
}
const unlock = async ({ opts }) =>
  connection.spawnUnlockDaemon(await cli.getUnlockedClient(opts), Number(opts.ttl || 1800), sessionApi.activeSocketPath());
async function status({ callOp, activeSock }) {
  const snapshot = await callOp('status');
  return { ...snapshot, session_daemon: Boolean(activeSock), subscriptions: await inspectAllAgentsAsync() };
}
async function privacy({ opts }) {
  const version = cli.readVersion();
  if (opts.json) return { version, privacy: privacyGuide };
  if (cli.prompts) return portalSelect({ version, title: 'privacy and access', reader: true, fields: privacyGuide });
  printPrivacyBriefing({ version });
}
async function security({ opts }) {
  const version = cli.readVersion();
  const steps = [
    'Review the network, wallet, recipient, amount and data before approving a request.',
    'Run octra lock on each device to close its local session and clear pending approvals.',
    'Keep your recovery file separate from your password. Never share passwords or private keys in chat.',
    'Verify the Circle owner address independently before joining with --owner <address>.',
    'New solo Circles use symmetric-only encryption (AES-256-GCM + bucket padding + scrypt KDF) with no onchain P-256 key wrap. Pass --local-vault to keep even the encrypted wallet backup offchain.',
    'Updating the CLI leaves deployed Circle programs and historical records unchanged.',
    'Only the original owner can request a legacy entry in a private terminal with octra secret get <name-or-id> --legacy-recovery.'
  ];
  const [title, body] = ['security and recovery', steps.map((line, i) => i + 1 + '. ' + line)];
  if (cli.prompts) return portalSelect({ version, title, reader: true, body });
  const text = ['octra ' + version + ' / ' + title, '', ...body].join('\n');
  console.log(opts.json ? JSON.stringify({ version, session_protocol: 3, steps }, null, 2) : text);
}
async function keys({ opts, cmd, pos, unlockDirect, activeSock }) {
  const client = await unlockDirect();
  const envNewPw = process.env.OCTRA_NEW_PASSWORD || process.env.OCTRA_CLOUD_NEW_PASSWORD || '';
  delete process.env.OCTRA_NEW_PASSWORD;
  delete process.env.OCTRA_CLOUD_NEW_PASSWORD;
  let newPassword = opts['new-password'] || envNewPw || '';
  if (!newPassword && cmd !== 'rotate-key') {
    newPassword = await cli.commandSecret('new workspace password (12+ chars): ');
    if (process.stdin.isTTY) {
      if (newPassword.length < 12) helpers.invalid('use at least 12 characters');
      const again = await cli.commandSecret('repeat new workspace password: ');
      if (again !== newPassword) helpers.invalid('passwords do not match');
    }
  }
  if (newPassword && newPassword.length < 12) helpers.invalid('use at least 12 characters');
  if (newPassword) sessionApi.assertWritableStateDir();
  let vaultUpdated = false;
  const saveVault = v2 => {
    if (v2) vaultUpdated = sessionApi.updateWorkspaceVault(client.circleId, v2, client.shardChain) || vaultUpdated;
  };
  const onPasswordCommitted = ({ vault_v2 }) => saveVault(vault_v2);
  let res;
  try {
    res =
      cmd === 'rotate-key'
        ? await client.rotateKeyEpoch({ revokeAddr: opts.revoke || pos[1] || '', newPassword, onPasswordCommitted })
        : await client.changePassword(newPassword, { onPasswordCommitted });
  } catch (err) {
    saveVault(err?.details?.vault_v2 || err?.details?.password_change?.vault_v2);
    throw err;
  }
  saveVault(res?.vault_v2);
  if (cmd === 'rotate-key') {
    const liveSock =
      activeSock || (await sessionApi.pingSession().catch(err => (cli.warn('session check failed: ' + errorMessage(err)), null)));
    if (liveSock && helpers.matchesWorkspace(liveSock, client)) {
      try {
        const owner_token = process.env.OCTRA_OWNER_TOKEN || sessionApi.ownerSessionToken(client, liveSock);
        await helpers.syncRotatedKeyToSession(client, liveSock.session_id, owner_token, res.key_epoch);
      } catch (err) {
        res.session_sync_warning = 'local session sync failed (run octra lock and unlock): ' + errorMessage(err);
      }
    }
  }
  const { vault_v2: _hiddenVault, ...safeRes } = res || {};
  return { ...safeRes, ...(newPassword && { vault_updated: vaultUpdated }) };
}
async function confirmChange(opts, { network, circleId }, action, extra) {
  if (opts.yes) return;
  const fields = Object.entries({ network, circle: circleId, ...extra });
  await cli.confirm({ title: 'review ' + action, action, fields });
}
async function upgrade({ opts }) {
  const client = await cli.getUnlockedClient(opts);
  const status = await client.getStatus();
  const metaOwner = status?.meta?.owner || '';
  if (metaOwner && metaOwner !== client.signer.address)
    helpers.invalid('only the circle owner can upgrade the circle program', AuthError);
  const curVersion = String(status?.meta?.version || '').trim();
  const wasmPayload = helpers.upgradeCandidate(opts.wasm || helpers.DEFAULT_WASM);
  if (!opts.force && curVersion && !isOutdatedCircleVersion(curVersion) && wasmPayload.version === curVersion)
    helpers.invalid(`circle is already running ${curVersion} (pass --force to re-upload)`);
  const details = { current: curVersion || 'unknown', target: wasmPayload.version, sha256: wasmPayload.sha256 };
  await confirmChange(opts, client, 'upgrade circle program', details);
  return client.upgradeProgram(wasmPayload);
}
async function rollover({ opts }) {
  sessionApi.assertWritableStateDir();
  const client = await cli.getUnlockedClient(opts);
  const wasmBytes = readWasmBytes(opts.wasm || helpers.DEFAULT_WASM);
  await confirmChange(opts, client, 'deploy and switch to a new public circle', { owner: client.signer.address });
  const res = await client.rollover(wasmBytes, client.password);
  const cfg = sessionApi.loadLocalConfig();
  if (!cfg.circle_id || cfg.circle_id === res.prev_circle)
    sessionApi.saveLocalConfig({ ...cfg, circle_id: res.next_circle, privacy_class: 'public' });
  return res;
}
async function readOnly({ pos, opts }) {
  const mode = String(pos[1] || '').toLowerCase();
  if (!['on', 'off', 'true', 'false', '1', '0'].includes(mode))
    helpers.invalid('usage: octra set-read-only on|off [--circle <oct...>]');
  return (await cli.getUnlockedClient(opts)).setReadOnly(mode === 'on' || mode === 'true' || mode === '1');
}
async function deploy({ opts }) {
  const wallet = cli.loadWalletOpt(opts);
  if (!wallet) helpers.invalid('--wallet <file.json> required to deploy (or run "octra init" for guided setup)');
  sessionApi.assertWritableStateDir();
  const { network, rpcUrl, net } = cli.resolveTarget(opts);
  const privacyClass = resolvePrivacyForNetwork(opts.privacy || '', network, { explicit: Boolean(opts.privacy) });
  await verifyRpcNetwork(new Rpc(rpcUrl), net);
  const preset = Boolean(cli.suppliedPassword(opts));
  const password = await cli.resolvePassword(opts, 'set new workspace password (12+ chars): ');
  if (!preset && process.stdin.isTTY && (await cli.commandSecret('confirm workspace password: ')) !== password)
    helpers.invalid('passwords do not match');
  const [cloudName, wasmBytes] = [opts.name || 'octra workspace', readWasmBytes(opts.wasm || helpers.DEFAULT_WASM)];
  const account = { rpcUrl, network, wallet, wasmBytes, password, privacyClass };
  const description = opts.desc || helpers.workspaceDescription;
  const labels = { name: cloudName, description, handle: opts.handle || 'owner', ownerLabel: opts.label || 'owner' };
  const deployed = await AgentCloudClient.deployNew({ ...account, ...labels, ...cli.vaultOptions(opts) });
  const { circle_id, owner, handle, txs } = deployed;
  const fields = helpers.saveDeployment(net, deployed, { cloudName, handle, owner }, true);
  await seedStarterContexts(deployed.client, { ...fields, cloudName, networkId: network, rpcUrl });
  const rec = opts['recovery-out'] ? helpers.saveRecovery(opts['recovery-out'], recoveryApi.buildRecoveryRecord(fields)) : '';
  if (opts.unlock) await connection.spawnUnlockDaemon(deployed.client, Number(opts.ttl || 1800));
  const result = { ok: true, network, circle_id, privacy_class: fields.privacyClass, rpc_url: rpcUrl, owner, handle, txs };
  return { ...result, recovery_file: rec || undefined };
}
async function verifyFile(opts, recovery) {
  const net = resolveNetwork({ network: recovery.network, rpcUrl: opts.rpc || recovery.rpc_url || '' });
  if (!opts.rpc && recovery.rpc_url && net.custom_rpc && !opts.yes)
    helpers.invalid(`recovery file specifies custom RPC ${recovery.rpc_url}. review it and pass --rpc to confirm`);
  await verifyRpcNetwork(new Rpc(net.rpc_url), net);
  const password = await cli.resolvePassword(opts);
  const ownerAddress = opts.owner || '';
  const verified = await recoveryApi.verifyRecoveryRestore({ recovery, password, rpcUrl: net.rpc_url, ownerAddress });
  return { net, recovery, verified };
}
async function join({ opts, pos }) {
  let client, joined;
  if (opts.recovery) {
    const [recovery, requestedNet] = [recoveryApi.readRecoveryFile(opts.recovery), cli.requestedNetwork(opts)];
    if (requestedNet && requestedNet !== recovery.network)
      helpers.invalid('recovery file is for ' + recovery.network + ', not ' + requestedNet);
    const { net, verified } = await verifyFile(opts, recovery);
    client = verified.client;
    const owner = verified.status?.meta?.owner || opts.owner || verified.owner;
    joined = { restored: true, ...helpers.saveJoin(net, { ...verified, owner }, recovery) };
  } else {
    const circleId = opts.circle || pos[1];
    if (!CIRCLE_RE.test(circleId || '')) helpers.invalid('valid --circle <oct...> or --recovery <file.octra.json> required');
    const { network, rpcUrl, net } = cli.resolveTarget(opts);
    await verifyRpcNetwork(new Rpc(rpcUrl), net);
    const [handle, wallet, vaultV2] = [opts.handle || '', cli.loadWalletOpt(opts), opts.vault || ''];
    const password = wallet && opts['no-password'] ? '' : await cli.resolvePassword(opts, 'workspace password: ');
    const ownerAddress = opts.owner || '';
    client = await AgentCloudClient.unlock({ rpcUrl, network, circleId, password, wallet, vaultV2, handle, ownerAddress });
    joined = helpers.saveJoin(net, { client, status: await client.getStatus() }, { handle, vault_v2: vaultV2 });
  }
  if (!opts['no-unlock'] && opts.unlock !== false) await connection.spawnUnlockDaemon(client, Number(opts.ttl || 1800));
  return { ok: true, ...joined };
}
async function recovery({ pos, opts }) {
  const sub = pos[1] || 'export';
  if (sub === 'verify') {
    const filePath = pos[2] || opts.file || opts.recovery || '';
    if (!filePath) helpers.invalid('usage: octra recovery verify <file.octra.json>');
    const { verified } = await verifyFile(opts, recoveryApi.readRecoveryFile(filePath));
    const { network, circle_id, owner, handle, privacy_class, key_epoch } = verified;
    return { ok: true, verified: true, network, circle_id, owner, handle, privacy_class, key_epoch };
  }
  if (sub === 'export') {
    const { cfg, network, circleId, handle } = cli.resolveTarget(opts);
    const client = await cli.getUnlockedClient(opts);
    const rec = await helpers.workspaceRecovery(client, cfg, network, handle, cli.warn, circleId);
    const outPath = helpers.saveRecovery(opts.out || recoveryApi.defaultRecoveryPath(network, rec.circle_id), rec);
    const { circle_id, owner, privacy_class } = rec;
    const result = { ok: true, file: outPath, network, circle_id, handle: rec.handle, owner, privacy_class };
    return { ...result, contains_password: false };
  }
  helpers.invalid('usage: octra recovery <export [--out <path>] | verify <file.octra.json>>');
}
async function docs({ pos, opts }) {
  const [sub, networkId, rpcUrl] = [pos[1]?.trim().toLowerCase(), cli.requestedNetwork(opts) || 'mainnet', opts.rpc || ''];
  const arg = pos.slice(2).join(' ').trim();
  if (['sync', 'refresh'].includes(sub)) {
    const endpoint = rpcUrl || resolveNetwork({ network: networkId }).rpc_url;
    const res = await syncOctraDocs({ docsCircleId: opts.circle || '', rpcUrl: endpoint, force: !!opts.force, minIntervalMs: 0 });
    if (!res.ok) process.exitCode = 1;
    if (opts.json) return res;
    if (!res.ok) throw new ProtocolError('docs sync failed: ' + res.error);
    return console.log('docs synced via ' + res.source + ' · ' + res.total_pages + ' pages');
  }
  if (sub === 'circle') return { docs_circle_id: helpers.docsCircle(arg) };
  const cache = getDocsCacheStatus();
  if (sub === 'status') return cache;
  if (['list', 'ls'].includes(sub)) return listCachedDocs({ networkId });
  if (['search', 'find', 'read', 'get'].includes(sub)) {
    const [query, page, action] = [arg || opts.query, arg || opts.page, ['search', 'find'].includes(sub) ? 'search' : 'get'];
    if (!(action === 'get' ? page : query)) helpers.invalid('provide a query or page');
    const res = queryDocsCache({ action, query, page, limit: Number(opts.limit || 6), networkId });
    return !opts.json && action === 'get' ? console.log(ttyText(res.body)) : res;
  }
  if (sub) helpers.invalid('unknown docs command');
  const reference = buildOctraDocsReference({ networkId, rpcUrl, cacheStatus: cache });
  if (!opts.json) return console.log(reference);
  return { network: networkId, cache, bridge: OCTRA_BRIDGE_CONTRACTS, urls: OCTRA_DOCS_URLS, reference };
}
export async function playbook({ pos, opts, activeSock, session, callOp }) {
  const sub = pos[1] || 'show';
  const { cfg, network: networkId, rpcUrl, circleId, handle } = cli.resolveTarget(opts);
  const sameCircle = cfg.circle_id === circleId;
  let privacyClass = '';
  if (CIRCLE_RE.test(circleId || '')) {
    try {
      const local = activeSock && activeSock.rpc_url === rpcUrl;
      const info = await (local ? session('circle_info', { circleId }) : new Rpc(rpcUrl).circleInfo(circleId));
      if (!info?.privacy_error && info?.privacy_class) privacyClass = normalizePrivacyClass(info.privacy_class);
    } catch (err) {
      cli.warn('circle privacy unavailable: ' + errorMessage(err));
    }
  }
  const [owner, cloudName] = [sameCircle ? cfg.owner : '', sameCircle ? cfg.cloud_name : ''];
  const buildBody = privacyClass => buildAgentsPlaybook({ cloudName, networkId, rpcUrl, circleId, handle, owner, privacyClass });
  if (sub === 'show' || sub === 'print') {
    const body = buildBody(privacyClass);
    return opts.json ? { slot: AGENTS_PLAYBOOK_SLOT, body } : console.log(ttyText(body));
  }
  if (sub === 'sync' || sub === 'install' || sub === 'init') {
    const makeParams = mode => helpers.playbookNote(buildBody(mode), opts.agent || handle || 'owner');
    return callOp('ctx_put', makeParams(privacyClass), c => c.putContext(makeParams(helpers.livePrivacy(c))));
  }
  helpers.invalid(`unknown playbook subcommand: ${sub} (use show or sync)`);
}
const { subscriptions: subs, agent, model, local, daemon: _daemon, mcp, run, cron } = agents;
const tools = { subs, connect: subs, disconnect: subs, agent, model, local, _daemon, 'mcp-server': mcp };
const account = { lock, unlock, deploy, join, recovery, 'wallet-new': connection.walletNew };
const standalone = { ...tools, ...account, privacy, security, docs };
const { wallet, chain, intent, balance, withdraw, receive, privateBalance } = connection;
const funds = { wallet, chain, intent, do: intent, balance, withdraw, receive, fund: receive };
const { files, handoff, secret, resetDevices, chat, clear, ctx, resume, exec, members, member } = work;
const records = { records: files, checkout: files, push: files, capacity: files, 'reset-devices': resetDevices };
const admin = { status, passwd: keys, 'rotate-key': keys, upgrade, rollover, 'set-read-only': readOnly, playbook };
const shared = { chat, clear, ctx, handoff, hf: handoff, resume, secret, sec: secret, exec, members, member };
const commands = { ...shared, ...records, ...funds, ...admin, run, cron, compute: cli.compute, circle: cli.circle };
for (const key of ['encrypt', 'decrypt', 'stealth', 'claim']) commands[key] = privateBalance;
export async function dispatch(ctx) {
  const { pos, opts, cmd } = ctx;
  let handler = Object.hasOwn(standalone, cmd) && standalone[cmd];
  if (!handler) {
    if (!Object.hasOwn(commands, cmd)) helpers.invalid('unknown command: ' + cmd + ' (run "octra help")');
    const markdown = ['hf', 'handoff'].includes(cmd) && cli.markdown.includes(pos[1]);
    if (markdown && pos[1] !== 'export') ctx.prepared = markdownCommand(pos, opts);
    if (ctx.prepared?.preview) return;
    Object.assign(ctx, await connection.connectWorkspace(ctx));
    handler = markdown ? files : commands[cmd];
  }
  const result = await handler(ctx);
  if (result !== undefined) {
    cli.finishPrompts();
    outputFor(cmd, opts, result);
  }
}
