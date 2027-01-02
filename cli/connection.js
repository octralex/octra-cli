import { shutdownPvacWorkers } from '../lib/pvac-wasm.js';
import { invalid, isPresent, matchesWorkspace, walletFields } from '../lib/ui-helpers.js';
import * as cli from './parse.js';
import * as sessionApi from '../lib/session.js';
import { getAgentModel } from '../lib/models.js';
import { loadSettings } from '../lib/settings.js';
import { parseLocalModelConfig, runLocalModelTurn } from '../lib/local-model.js';
import { ProtocolError, AuthError, errorMessage } from '../lib/errors.js';
import { isReservedSystemSlot } from '../lib/agent-names.js';
import { generateWallet } from '../lib/crypto.js';
import { writeExclusive } from '../lib/fs-safe.js';
import { signatureReview, tryParseIntent, executeIntent, findWallet } from '../lib/intents.js';
import { normalizeChain, explorerAddressUrl } from '../lib/wallets.js';
import { matchesWorkspaceId } from '../lib/daemon-local.js';
import { NETWORKS, resolveNetwork } from '../lib/networks.js';
import { privacySpin, privateBalance, runOwnerPrivacyExec } from './cmd-privacy.js';
export { privateBalance };
function privateWrite(op, params) {
  if (op === 'handoff_create') return params.isPrivate || params.private || String(params.toAgent).toLowerCase() === 'local';
  if (op !== 'ctx_put') return false;
  const tags = Array.isArray(params.tags) ? params.tags : String(params.tags || '').split(',');
  return tags.some(tag => String(tag).trim().toLowerCase() === 'local-only') || isReservedSystemSlot(params.slot);
}
const notes = { ctx_list: 'listContexts', ctx_put: 'putContext', handoff_list: 'listHandoffs', handoff_create: 'createHandoff' };
const wallets = { wallet_create: 'createWallet', wallet_import: 'importWallet', wallet_add_watch: 'addWatchWallet' };
const operations = { ...notes, ...wallets, secret_list: 'listSecrets', secret_put: 'putSecret', member_add: 'addMember' };
const status = { status: 'getStatus', member_list: 'listMembers', wallet_list: 'listWallets' };
status.encrypted_balance = 'getEncryptedBalance';
async function directCall(client, op, p, run) {
  if (run) return run(client, p);
  if (Object.hasOwn(operations, op)) return client[operations[op]](p);
  if (Object.hasOwn(status, op)) return client[status[op]]();
  if (op === 'ctx_get') return client.getContext(p.slot);
  if (op === 'secret_get') return client.getSecret(p.name, { callerRole: p.callerRole });
  if (op === 'handoff_get') return client.getHandoff(p.hid, p.includeNotes);
  if (op === 'wallet_history') return client.getWalletHistory(p.name, { limit: p.limit });
  if (op === 'wallet_tokens') return client.getWalletTokens(p.name, p.tokens);
  throw new ProtocolError('unsupported direct operation: ' + op);
}
export async function connectWorkspace({ cmd, opts, pos, isAgentSubprocess, client }) {
  const externalRpc = cmd === 'chain' || (cmd === 'wallet' && ['new', 'import', 'add'].includes(pos[1]));
  const clears = {
    ...(externalRpc && { rpc: undefined }),
    ...(cmd === 'chain' && { wallet: undefined }),
    ...(cmd === 'compute' && { circle: undefined })
  };
  const clientOpts = { ...opts, ...clears };
  const useDirect = Boolean(client || clientOpts.wallet || opts.password || cli.suppliedPassword(opts));
  const queueOperation =
    (cmd === 'wallet' && ['proposals', 'approvals', 'approve', 'reject'].includes(pos[1])) ||
    (['do', 'intent'].includes(cmd) && /^(?:approve|reject)\b/i.test(String(opts.intent || pos[1] || '').trim())) ||
    Boolean(opts.propose);
  const activeSock = !useDirect || queueOperation ? await sessionApi.pingSession() : null;
  if (client && activeSock && !matchesWorkspace(activeSock, client)) throw new AuthError('session workspace changed');
  if (activeSock && cmd !== 'circle') {
    const { workspaceId, circleId, rpcUrl, network: wantNet } = cli.resolveWorkspace(clientOpts);
    const netSelected = cli.requestedNetwork(opts) || cli.envNetwork();
    const endpointSelected = cli.requestRpc(clientOpts) || netSelected;
    const wantId = workspaceId || circleId || '';
    const netMismatch = Boolean(netSelected && activeSock.network && activeSock.network !== wantNet);
    if (
      (wantId && !matchesWorkspaceId(activeSock, wantId)) ||
      (endpointSelected && (activeSock.rpc_url !== rpcUrl || netMismatch))
    ) {
      const kind = activeSock.workspace_mode === 'local' ? 'workspace' : 'circle';
      throw new AuthError(
        `agent session is open on a different ${kind} or endpoint. run octra lock or octra unlock for the intended workspace.`
      );
    }
  }
  let ownerToken = isAgentSubprocess ? '' : process.env.OCTRA_OWNER_TOKEN || '';
  const sharedOps = cli.words`ctx_list ctx_get ctx_put handoff_list handoff_get handoff_create handoff_claim handoff_note handoff_status intent_run wallet_propose_privacy wallet_proposals`;
  const ownerOps = cli.words`lock circle_view circle_info workspace_record ctx_raw member_list member_add profile_update sync_keys secret_list secret_get secret_put wallet_create wallet_import cron_record_run wallet_add_watch wallet_approve wallet_reject compute_propose withdraw chat_clear stealth_scan encrypted_balance privacy_exec`;
  const directOpts = activeSock
    ? {
        ...clientOpts,
        mainnet: undefined,
        devnet: undefined,
        network: ['mainnet', 'devnet'].includes(activeSock.network) ? activeSock.network : '',
        rpc: activeSock.rpc_url || '',
        ...(activeSock.workspace_mode === 'local'
          ? { workspace: activeSock.workspace_id, circle: undefined }
          : { circle: activeSock.circle_id || activeSock.workspace_id, workspace: undefined })
      }
    : clientOpts;
  let directPending = client ? Promise.resolve(client) : null;
  const unlockDirect = promptLabel => (directPending ||= cli.getUnlockedClient(directOpts, promptLabel));
  const session = async (op, params = {}, onProgress, timeoutMs) => {
    const personal = !isAgentSubprocess && !params.callerScope;
    const interactive = personal && process.stdin.isTTY;
    const privileged = ownerOps.has(op) || (op === 'chain_call' && params.rpcUrl);
    const wantPropOwner =
      op === 'wallet_proposals' && (useDirect || interactive) && (cmd === 'wallet' || ['do', 'intent'].includes(cmd));
    const attachOwner =
      personal &&
      (privileged ||
        (interactive && privateWrite(op, params)) ||
        wantPropOwner ||
        (op === 'wallet_propose_privacy' && useDirect) ||
        (sharedOps.has(op) && ownerToken));
    if (attachOwner && !ownerToken) {
      if (!process.stdin.isTTY && !useDirect) throw new AuthError('owner unlock required. use the interactive octra workspace');
      const promptLabel = op === 'wallet_reject' ? 'workspace password to dismiss request #' + params.id + ': ' : undefined;
      ownerToken = sessionApi.ownerSessionToken(await unlockDirect(promptLabel), activeSock);
    }
    const request = { ...params, session_id: activeSock?.session_id };
    if (isAgentSubprocess) request.callerScope = 'cloud';
    const send = () => sessionApi.sessionCall(op, request, undefined, timeoutMs, onProgress);
    if (attachOwner) request.owner_token = ownerToken;
    try {
      return await send();
    } catch (err) {
      const retry = ['ctx_get', 'ctx_put', 'handoff_get', 'handoff_claim', 'handoff_note', 'handoff_status'].includes(op);
      if (!interactive || attachOwner || ownerToken || !retry || !/marked local-only/i.test(errorMessage(err))) throw err;
      ownerToken = sessionApi.ownerSessionToken(await unlockDirect(), activeSock);
      request.owner_token = ownerToken;
      return send();
    }
  };
  const queued = async id => {
    const p = (await session('wallet_proposals', { status: 'pending' })).proposals.find(p => p.id === id);
    if (!p) invalid('pending request not found. run octra wallet proposals.');
    return p;
  };
  const reviewQueued = async (id, { created = false } = {}) => {
    const item = await queued(id);
    if (item.kind === 'tx' && item.prepared?.simulation_ok === false) {
      const reason = item.prepared?.simulation_output || 'simulation failed';
      if (created)
        await session('wallet_reject', { id, reason: 'simulation failed' }).catch(err =>
          process.emitWarning('reject cleanup: ' + errorMessage(err))
        );
      invalid(`cannot approve request #${id}: transaction check failed (${reason})`);
    }
    try {
      if (!opts.yes) await cli.review(item);
    } catch (err) {
      if (created)
        await session('wallet_reject', { id, reason: 'cancelled in CLI' }).catch(cause => {
          throw new ProtocolError('not approved. could not dismiss request #' + id + '. check approvals (tab 7).', { cause });
        });
      throw err;
    }
    return session('wallet_approve', { id }, undefined, item.kind === 'privacy' ? 300000 : 180000);
  };
  const propose = async (op, params) => {
    if (isAgentSubprocess && !opts.propose)
      throw new AuthError('agents cannot approve proposals. pass --propose to queue for owner review');
    if (!opts.propose && !isAgentSubprocess && !ownerToken) {
      if (!process.stdin.isTTY && !useDirect) throw new AuthError('owner unlock required. use the interactive octra workspace');
      ownerToken = sessionApi.ownerSessionToken(await unlockDirect(), activeSock);
    }
    const pending = await session(op, { agent: cli.caller(), ...params });
    if (opts.propose) return pending;
    const { proposal } = await reviewQueued(pending.proposal_id, { created: true });
    return proposal.result;
  };
  const callOp = activeSock
    ? (op, params) => session(op, params)
    : async (op, p, fn) => directCall(await unlockDirect(), op, p, fn);
  const sessionWorkspace = (scope = '') => {
    const call = (op, params) => session(op, scope ? { ...params, callerScope: scope } : params);
    const network = activeSock.network || cli.resolveWorkspace(clientOpts).network;
    const { workspace_mode = 'circle', workspace_id, circle_id: circleId, rpc_url: rpcUrl, handle, address } = activeSock;
    const target = {
      workspaceMode: workspace_mode,
      workspaceId: workspace_id || circleId,
      circleId,
      rpcUrl,
      network,
      handle,
      signer: { address }
    };
    const operation = name => params => call(name, params);
    const getContext = slot => call('ctx_get', { slot });
    const notes = { getContext, listContexts: operation('ctx_list'), putContext: operation('ctx_put') };
    const getHandoff = hid => call('handoff_get', { hid, includeNotes: true });
    const claimHandoff = (hid, params) => call('handoff_claim', { hid, ...params });
    return { ...target, ...notes, getHandoff, listHandoffs: operation('handoff_list'), claimHandoff };
  };
  const endpointTurn = async (custom, task, fallback = null) => {
    const config = custom
      ? {
          url: custom.url,
          model: getAgentModel(custom.id, { customAgents: [custom] }),
          label: custom.name,
          max_tool_rounds: 8,
          ...(custom.allow_insecure && { allow_insecure: true }),
          ...(custom.context_window && { context_window: custom.context_window })
        }
      : parseLocalModelConfig(loadSettings().local_model);
    if (!config) invalid('no local model configured (run "octra local set --model <name>" or "octra local detect")');
    const useSession = activeSock && !config.token_secret;
    const client = useSession ? sessionWorkspace(custom ? 'cloud' : '') : fallback || (await unlockDirect());
    const scope = custom ? { agentId: custom.id, callerScope: 'cloud' } : {};
    const promptLocalOnly = !custom && !isPresent(task.handoffId);
    const sessionSock = activeSock && (useSession || matchesWorkspace(activeSock, client)) ? sessionApi.activeSocketPath() : null;
    return runLocalModelTurn({ config, client, promptLocalOnly, ...task, ...scope, sessionSock });
  };
  const hasOwner = () => Boolean(ownerToken);
  return { activeSock, session, unlockDirect, sessionWorkspace, endpointTurn, reviewQueued, propose, callOp, hasOwner };
}
export const { lockLegacy, lockSession } = sessionApi;
export const spawnUnlockDaemon = (client, ttlSec = 1800, sock = '', ownerToken = '') =>
  sessionApi.spawnSessionDaemon(client, { cliPath: cli.cliPath, ttlSec, sock, ownerToken });
export async function walletNew({ opts }) {
  const w = generateWallet();
  return !opts.out ? w : { ok: true, address: w.address, path: writeExclusive(opts.out, JSON.stringify(w, null, 2) + '\n') };
}
export async function sendPrepared(client, prepared, yes) {
  if (prepared?.prepared?.simulation_ok === false)
    invalid('transaction check failed (' + (prepared.prepared.simulation_output || 'simulation failed') + ')');
  if (!yes) await cli.review({ kind: 'tx', ...prepared });
  return client.executePreparedWalletTx(prepared.wallet, prepared.prepared);
}
export async function signMessage(client, { name, message }, yes) {
  if (!yes) await cli.review(await signatureReview(client, name, message));
  return client.signWalletMessage(name, message);
}
export async function wallet({ pos, opts, callOp, activeSock, session, propose, reviewQueued, unlockDirect }) {
  const sub = pos[1] || 'ls';
  const [name, chain] = [pos[2], opts.chain || (sub === 'new' ? 'octra' : '')];
  if (['ls', 'list'].includes(sub)) return callOp('wallet_list');
  if (['new', 'import', 'add'].includes(sub)) {
    if (!name || !chain) invalid('provide a wallet name and --chain');
    const meta = { ...walletFields(opts, name, chain), tags: opts.tags ? cli.parseList(opts.tags) : [chain] };
    if (sub === 'new') return callOp('wallet_create', meta);
    if (sub === 'add' && (!opts.key || opts['watch-only'])) {
      if (!opts.address) invalid('--address required');
      return callOp('wallet_add_watch', { ...meta, address: opts.address });
    }
    const secretInput = await cli.secretInput(opts, opts.key, 'private key for ' + name + ': ', true);
    return callOp('wallet_import', { ...meta, secretInput });
  }
  if (sub === 'balance' || sub === 'bal') return callOp('wallet_balance', { name }, c => c.getWalletBalance(name));
  if (sub === 'tokens') return callOp('wallet_tokens', { name, tokens: cli.parseList(opts.tokens) });
  if (['history', 'txs'].includes(sub))
    return callOp('wallet_history', { name: name || 'octra', limit: Number(opts.limit || 10) });
  if (sub === 'proposals' || sub === 'approvals') {
    if (!activeSock) invalid('session daemon is locked (proposals live in the unlocked RAM daemon)', AuthError);
    return session('wallet_proposals', { status: opts.status || 'all' });
  }
  if (sub === 'approve' || sub === 'reject') {
    const id = cli.parsePosIntOpt(name, 'proposal ID');
    if (!activeSock) invalid('session daemon is locked (run "octra unlock" first)', AuthError);
    return sub === 'approve' ? reviewQueued(id) : session('wallet_reject', { id, reason: opts.reason || 'rejected by owner' });
  }
  if (['send', 'sign'].includes(sub)) {
    const [sign, message] = [sub === 'sign', opts.message || pos.slice(3).join(' ')];
    if (!name || (sign ? !message : !opts.to || !(opts.amount || opts.method))) invalid('use octra help wallet');
    const params = [].concat(cli.parseJsonParamsOpt(opts));
    const { to, amount = '', data = '0x', method = '' } = opts;
    const request = sign ? { name, message } : { name, to, amount, data, txB64: opts['tx-b64'] || '', method, params };
    if (activeSock) return propose(sign ? 'wallet_propose_sign' : 'wallet_propose_tx', request);
    if (opts.propose) invalid('run octra unlock before queuing a request', AuthError);
    const client = await unlockDirect();
    return sign ? signMessage(client, request, opts.yes) : sendPrepared(client, await client.prepareWalletTx(request), opts.yes);
  }
  invalid(`unknown wallet subcommand: ${sub}`);
}
export async function chain({ pos, opts, callOp }) {
  const sub = pos[1];
  if (sub === 'call') {
    const method = opts.method || pos[2];
    if (!method) invalid("usage: octra chain call --chain <id> --method <rpc_method> [--params '[...]'] [--wallet <name>]");
    const params = cli.parseJsonParamsOpt(opts);
    const req = { chain: opts.chain || '', wallet: opts.wallet || '', rpcUrl: opts.rpc || '', method, params };
    return callOp('chain_call', req, c => c.callChain(req));
  }
  invalid(`unknown chain subcommand: ${sub}`);
}
export async function intent({ opts, pos, activeSock, unlockDirect, reviewQueued, session, isAgentSubprocess, callOp }) {
  const text = typeof opts.intent === 'string' && opts.intent ? opts.intent : pos.slice(1).join(' ').trim();
  if (!text) invalid('usage: octra do <intent>');
  const [agent, parsed] = [opts.agent || cli.caller(), tryParseIntent(text)];
  const spends = ['send', 'sign', 'circle_call', 'privacy', 'approve_proposal'].includes(parsed?.action);
  if (spends && !opts.propose && !opts.yes) cli.requireInteractive();
  if (parsed?.action === 'approve_proposal' || parsed?.action === 'reject_proposal') {
    if (!activeSock || opts.propose) invalid('open approvals in an unlocked workspace to review requests');
    const { proposal } =
      parsed.action === 'approve_proposal'
        ? await reviewQueued(parsed.id)
        : await session('wallet_reject', { id: parsed.id, reason: parsed.reason });
    return { ok: true, intent: parsed, proposal };
  }
  if (activeSock) {
    if (!isAgentSubprocess && !opts.propose && parsed?.action === 'privacy') {
      const { op, amount, to, output_id, from_epoch, refresh } = parsed;
      const req = {
        op,
        ...(amount && { amount }),
        ...(to && { to }),
        ...(output_id && { output_id }),
        ...(from_epoch && { from_epoch }),
        ...(refresh && { refresh: true })
      };
      return { ok: true, intent: parsed, result: await runOwnerPrivacyExec({ req, opts, callOp, session }) };
    }
    const res = await session('intent_run', { intent: text, agent });
    if (opts.propose || !res.requires_approval) return res;
    const { proposal } = await reviewQueued(res.result.proposal_id, { created: true });
    return { ok: true, intent: res.intent, proposal };
  }
  if (opts.propose) invalid('session daemon is locked (run "octra unlock" first to queue proposals)', AuthError);
  const client = await unlockDirect();
  const res = await executeIntent(client, text, { agent });
  if (!res.requires_approval || !(res.prepared || res.prepared_sign || res.prepared_privacy)) return res;
  let result;
  if (res.prepared) result = await sendPrepared(client, res.prepared, opts.yes);
  else if (res.prepared_privacy) {
    if (!opts.yes) await cli.review({ kind: 'privacy', ...res.prepared_privacy });
    const run = spin => client.executePrivacyAction(res.prepared_privacy.prepared, { onStatus: m => m && spin?.update(m) });
    try {
      result = await privacySpin(opts, 'running PVAC ' + res.prepared_privacy.prepared.op, run);
    } finally {
      await shutdownPvacWorkers();
    }
  } else result = await signMessage(client, res.prepared_sign, opts.yes);
  return { ok: true, intent: res.intent, result };
}
export const balance = ({ callOp }) => callOp('balance', {}, c => c.signer.balance());
export async function withdraw({ pos, opts, callOp }) {
  const [to, amount] = [pos[1], opts.amount || pos[2]];
  if (!to || (!amount && !opts['amount-raw'])) invalid('usage: octra withdraw <oct_addr> --amount <oct>');
  const isRaw = opts['amount-raw'] !== undefined;
  const amt = isRaw ? opts['amount-raw'] : amount;
  if (!opts.yes) {
    const primary = (await callOp('wallet_list')).primary_wallet;
    const prepared = { to, amount: amt, unit: isRaw ? 'raw OCT units' : 'OCT', family: 'octra' };
    const { chain, address } = primary;
    await cli.review({ kind: 'tx', wallet: 'octra', chain, address, prepared });
  }
  return callOp('withdraw', { to, amount: amt, isRaw }, c => c.withdrawOct(to, amt, isRaw));
}
export async function receive({ pos, callOp, opts, activeSock }) {
  if (pos.length > 2) invalid('usage: octra receive [wallet]');
  if (pos[1]) {
    const { primary_wallet, wallets } = await callOp('wallet_list');
    const w = findWallet([primary_wallet, ...wallets].filter(Boolean), pos[1]);
    if (!w || w.locked || !w.address) invalid('wallet "' + pos[1] + '" not found or unavailable');
    if (!w.is_primary) {
      const { id: network, unit } = normalizeChain(w.chain);
      const { name: wallet, address } = w;
      return { wallet, network, unit, address, explorer: explorerAddressUrl(network, address) };
    }
  }
  const st = await callOp('status');
  const liveRpc = st.rpc_url || activeSock?.rpc_url || '';
  const liveNet = st.network || activeSock?.network || '';
  const { network, net } = liveNet
    ? { network: liveNet, net: resolveNetwork({ network: liveNet, rpcUrl: liveRpc }) }
    : cli.resolveWorkspace(liveRpc ? { ...opts, rpc: liveRpc } : opts);
  const { address, balance, circle_id, workspace_mode, workspace_id } = st;
  const explorer = `${net.explorer_url}/address.html?addr=${address}`;
  const links = network === 'mainnet' ? { docs: NETWORKS.mainnet.docs } : { rpc_url: net.rpc_url };
  const ids = workspace_mode === 'local' ? { workspace_mode, workspace_id, circle_id: null } : { circle_id };
  return { network, address, balance, ...ids, explorer, ...links };
}
