import { canonicalAgent, isChatSyncSlot, isHiddenAgentReadSlot, isLocalOnlyContext } from './agent-names.js';
import { isLocalOnlyHandoff, isReservedSystemSlot, LOCAL_ONLY_TAG } from './agent-names.js';
import { normalizeSlotName } from './crypto-e2e.js';
import { pageWindow } from './client-contexts.js';
import { workspaceOperation } from './workspace-ops.js';
import { queryDocsCache } from './docs-sync.js';
import { recordRoutineResult } from './routines.js';
import { syncChatReset } from './session-state.js';
import { loadSettings } from './settings.js';
import { ValidationError, AuthError, ProtocolError, errorMessage } from './errors.js';
import { clean } from './terminal.js';
import { parseComputeModelConfig, validateComputeSpec } from './compute.js';
import { filterProposals } from './daemon-local.js';
import { executeIntent, signatureReview } from './intents.js';
export async function dispatchProposal(client, state, op, params, owner, call, reqSignal = null) {
  function assertQueueSpace() {
    const all = [...state.proposals.values()];
    if (all.filter(v => v.status === 'pending').length >= 64) throw new ValidationError('too many pending proposals');
    if (all.length >= 256 && !all.some(v => ['executed', 'failed', 'rejected'].includes(v.status)))
      throw new ValidationError('proposal queue is full');
  }
  async function withProposalSlot(fn) {
    assertQueueSpace();
    if ((state.preparingProposals || 0) >= 4) throw new ValidationError('too many concurrent proposal requests. retry shortly');
    state.preparingProposals = (state.preparingProposals || 0) + 1;
    try {
      return await fn();
    } finally {
      state.preparingProposals = Math.max(0, (state.preparingProposals || 1) - 1);
    }
  }
  function queue(p, fields) {
    assertQueueSpace();
    if (state.proposals.size >= 256) {
      const oldest = [...state.proposals.values()].find(v => ['executed', 'failed', 'rejected'].includes(v.status));
      if (!oldest) throw new ValidationError('proposal queue is full');
      state.proposals.delete(oldest.id);
    }
    const id = state.nextProposalId++;
    const label = (v, n) => clean(v).replace(/\s+/g, ' ').slice(0, n);
    const [created_at, agent, reason] = [new Date().toISOString(), label(p.agent || 'agent', 48), label(p.reason || '', 256)];
    state.proposals.set(id, { id, ...fields, status: 'pending', created_at, agent, reason, result: null, error: null });
    const next_step = 'Ask the owner to review proposal #' + id + ' in Approvals or via "octra wallet approve ' + id + '".';
    return { ok: true, proposal_id: id, status: 'pending_owner_approval', wallet: fields.wallet, chain: fields.chain, next_step };
  }
  const createTxProposal = p =>
    withProposalSlot(async () => {
      const txB64 = p.tx_b64 || p.txB64 || '';
      const big =
        Buffer.byteLength(String(p.data || ''), 'utf8') > 65536 ||
        Buffer.byteLength(String(txB64), 'utf8') > 65536 ||
        Buffer.byteLength(JSON.stringify(p.params || []), 'utf8') > 32768;
      if (big) throw new ValidationError('transaction proposal payload exceeds size limit');
      const tx = { name: p.name || 'octra', to: p.to || '', amount: p.amount || '', data: p.data || '0x', txB64 };
      const { max_fee_gwei: maxFeeGwei = null, max_priority_gwei: maxPriorityGwei = null, gas_limit: gasLimit = null } = p;
      const input = { ...tx, method: p.method || '', params: p.params || [], maxFeeGwei, maxPriorityGwei, gasLimit };
      const { wallet, chain, address, prepared } = await client.prepareWalletTx(input);
      const reply = queue(p, { kind: 'tx', wallet, chain, address, prepared });
      const { to, op, method, amount, unit, estimated_fee, simulation_ok, simulation_output } = prepared;
      const preview = { to, op: op || 'tx', method: method || undefined, amount, unit, estimated_fee };
      return { ...reply, from: address, ...preview, simulation_ok, simulation_output };
    });
  const createSignProposal = p =>
    withProposalSlot(async () => {
      const review = await signatureReview(client, p.name || 'octra', p.message);
      return { ...queue(p, review), address: review.address, message_preview: review.message.slice(0, 120) };
    });
  const createPrivacyProposal = p =>
    withProposalSlot(async () => {
      const { op, amount = '', to = '', output_id: outputId = 0, from_epoch: fromEpoch = 0, refresh = false } = p;
      const opts = { op, amount, to, outputId, fromEpoch, refresh: Boolean(refresh), includeEncrypted: owner };
      const { wallet, chain, address, prepared } = await client.preparePrivacyAction(opts);
      const owner_originated = Boolean(owner || !params.callerScope);
      const reply = queue(p, {
        kind: 'privacy',
        wallet,
        chain,
        address,
        prepared,
        ...(owner_originated && { owner_originated })
      });
      const { unit, recipient_resolved, estimated_fee, pvac_key_status } = prepared;
      const info = { op: prepared.op, amount: prepared.amount, unit, to: prepared.to, recipient_resolved };
      return { ...reply, kind: 'privacy', from: address, ...info, estimated_fee, pvac_key_status };
    });
  function createComputeProposal(p) {
    assertQueueSpace();
    const prepared = validateComputeSpec(p);
    if (!owner) {
      const saved = parseComputeModelConfig(loadSettings().compute_model);
      prepared.expected_validator_set_hash = saved?.circle_id === prepared.circle_id ? saved.expected_validator_set_hash : '';
    }
    const pm = client.primaryOctraWalletMeta?.(),
      address = pm?.address || client.signer?.address || '';
    const reply = queue(p, { kind: 'compute', wallet: 'octra', chain: pm?.chain || 'octra-devnet', address, prepared });
    const { circle_id, method_name, unit_price, fee_cap, max_quote, fuel_limit } = prepared;
    return { ...reply, kind: 'compute', from: address, circle_id, method_name, unit_price, fee_cap, max_quote, fuel_limit };
  }
  const listAllProposals = status => filterProposals(state.proposals, status, owner);
  if (op === 'wallet_propose_tx') return await createTxProposal(params);
  if (op === 'wallet_propose_sign') return await createSignProposal(params);
  if (op === 'wallet_propose_privacy') return await createPrivacyProposal(params);
  if (op === 'compute_propose') return await createComputeProposal(params);
  if (op === 'compute_model_get') return { model: parseComputeModelConfig(loadSettings().compute_model) };
  if (op === 'wallet_proposals') return listAllProposals(params.status || 'all');
  if (op === 'intent_run') {
    const viewJson = async () => {
      throw new AuthError('authenticated Circle views require the owner');
    };
    const metadata = {
      workspaceMode: client.workspaceMode || 'circle',
      workspaceId: client.workspaceId || client.circleId,
      circleId: client.circleId,
      network: client.network || 'mainnet',
      handle: client.handle,
      getStatus: () => call('status'),
      rpc: { viewJson }
    };
    const wallet = { listWallets: () => call('wallet_list'), getWalletBalance: name => call('wallet_balance', { name }) };
    const lists = { listContexts: p => call('ctx_list', p), listHandoffs: p => call('handoff_list', p) };
    const writes = { createHandoff: p => call('handoff_create', p), putContext: p => call('ctx_put', p) };
    const primaryOctraWalletMeta = () => client.primaryOctraWalletMeta();
    const intentClient = owner ? client : { ...metadata, ...wallet, ...lists, ...writes, primaryOctraWalletMeta };
    const listProposals = () => listAllProposals('all');
    const actions = {
      agent: params.agent || 'agent',
      proposeTx: createTxProposal,
      proposeSign: createSignProposal,
      proposePrivacy: createPrivacyProposal,
      listProposals
    };
    return executeIntent(intentClient, params.text || params.intent || '', actions);
  }
  if (['wallet_approve', 'wallet_reject'].includes(op)) {
    if (!owner) throw new AuthError('agents cannot ' + (op === 'wallet_approve' ? 'approve' : 'reject') + ' wallet proposals');
    const id = Number(params.id),
      p = state.proposals.get(id);
    if (!p) throw new ValidationError('proposal #' + id + ' not found');
    if (p.status !== 'pending') throw new ValidationError('proposal #' + id + ' is already ' + p.status);
    if (op === 'wallet_reject') {
      const reject_reason = String(params.reason || 'rejected by owner');
      Object.assign(p, { status: 'rejected', rejected_at: new Date().toISOString(), reject_reason });
      return { ok: true, proposal: p };
    }
    if (p.kind === 'privacy' && state.privacyRunning)
      throw new ValidationError('another privacy operation is already running. wait for it to finish.');
    p.status = 'processing';
    if (p.kind === 'privacy') state.privacyRunning = true;
    let activeSignedHash = '';
    const onSigned = info => {
      if (!info?.tx_hash) return;
      if (info.confirmed) {
        activeSignedHash = '';
        const { tx_hash: _dropTx, state: _dropSt, ...rest } = p.result || {};
        p.result = info.subOp === 'key_switch' ? { ...rest, key_switch_tx: info.tx_hash } : rest;
        return;
      }
      activeSignedHash = info.tx_hash;
      p.result = { ...(p.result || {}), tx_hash: activeSignedHash, state: 'unknown' };
    };
    const signal = reqSignal || state.abortController?.signal || null;
    try {
      if (p.kind === 'tx') p.result = await client.executePreparedWalletTx(p.wallet, p.prepared, { onSigned });
      else if (p.kind === 'privacy') p.result = await client.executePrivacyAction(p.prepared, { onSigned, signal });
      else if (p.kind === 'compute') p.result = await client.executeResourceCompute(p.prepared);
      else p.result = await client.signWalletMessage(p.wallet, p.message);
      const pending = p.result?.ok === false && (p.result.pending || ['pending', 'unknown'].includes(p.result.state));
      Object.assign(p, { status: pending ? 'unknown' : 'executed', executed_at: new Date().toISOString() });
      return { ok: true, proposal: p };
    } catch (err) {
      const tx_hash = err?.tx_hash || activeSignedHash || '';
      const stateVal = err?.state || (tx_hash ? 'unknown' : '');
      const uncertain = ['unknown', 'pending'].includes(stateVal) || (Boolean(tx_hash) && stateVal !== 'failed');
      const partial = {
        ...(err?.key_switch_tx && { key_switch_tx: err.key_switch_tx }),
        ...(err?.claimed && { claimed: err.claimed })
      };
      if (tx_hash || Object.keys(partial).length) {
        if (tx_hash && err && typeof err === 'object') {
          err.tx_hash = tx_hash;
          err.state = stateVal || 'unknown';
          if (typeof err.message === 'string' && !err.message.includes(tx_hash))
            err.message += ` (tx_hash: ${tx_hash}${uncertain ? ', verify before retrying' : ''})`;
        }
        p.result = { ...(p.result || {}), ...partial, ...(tx_hash && { tx_hash, state: stateVal || 'unknown' }) };
      }
      const cancelled = err?.code === 'ERR_CANCELLED' && !tx_hash && !Object.keys(partial).length;
      const fail = { status: uncertain ? 'unknown' : 'failed', executed_at: new Date().toISOString(), error: errorMessage(err) };
      Object.assign(p, cancelled ? { status: 'pending', error: '' } : fail);
      throw err;
    } finally {
      if (p.kind === 'privacy') state.privacyRunning = false;
    }
  }
  throw new ProtocolError(`unknown session op: ${op}`);
}
const passthrough = {
  status: (c, _p, owner) => c.getStatus({ includeEncrypted: owner }),
  circle_info: (c, p) => (c.workspaceMode === 'local' ? c.circleInfo(p.circleId) : c.rpc.circleInfo(p.circleId, c.signer)),
  circle_view: (c, p) =>
    c.workspaceMode === 'local'
      ? c.circleView(p.circleId, p.method, p.params)
      : c.rpc.viewJson(p.circleId, p.method, p.params || [], c.signer),
  member_list: (c, p) => c.listMembers(p.page || 1, p.limit || 50),
  member_add: (c, p) => c.addMember(p),
  profile_update: (c, p) => c.updateOwnProfile(p.profile || {}),
  wallet_list: c => c.listWallets(),
  wallet_balance: (c, p) => c.getWalletBalance(p.name),
  wallet_tokens: (c, p) => c.getWalletTokens(p.name, p.tokens || []),
  wallet_history: (c, p) => c.getWalletHistory(p.name || 'octra', { limit: p.limit || 10 }),
  encrypted_balance: c => c.getEncryptedBalance(),
  stealth_scan: (c, p) =>
    c.scanStealthOutputs({ fromEpoch: p.from_epoch || 0, beforeId: p.before_id || 0, limit: p.limit || 100 }),
  chat_clear: (c, p) => syncChatReset(c, { agent: p.agent || 'owner' }),
  wallet_create: (c, p) => c.createWallet(p),
  wallet_import: (c, p) => c.importWallet(p),
  wallet_add_watch: (c, p) => c.addWatchWallet(p),
  balance: c => c.signer.balance()
};
function checkSlot(slot, owner, writing = false, display = slot) {
  if (isChatSyncSlot(slot)) throw new AuthError('context "' + display + '" is reserved for chat sync');
  if (!owner && (writing ? isReservedSystemSlot(slot) : isHiddenAgentReadSlot(slot)))
    throw new AuthError(writing ? 'reserved workspace slot' : 'context "' + display + '" is hidden from agents');
}
const list = value => (Array.isArray(value) ? value : String(value || '').split(','));
function paginateFiltered(result, field, predicate, page, limit, fallback) {
  const all = (result[field] || []).filter(predicate);
  const { start, end, ...view } = pageWindow(page, limit, fallback);
  return { ...result, ...view, total: all.length, truncated: end < all.length, [field]: all.slice(start, end) };
}
const visibleSecret = s => s.kind !== 'wallet' && !s.archived && s.policy === 'agent-readable';
export async function dispatchRpc(client, state, { op, params }, owner, onProgress = null, reqSignal = null) {
  if (Object.hasOwn(passthrough, op)) return passthrough[op](client, params, owner);
  if (op === 'workspace_record') {
    if (params.options?.expandOnce) throw new AuthError('expansion requires a direct owner unlock');
    if (!params.options?.confirm) return workspaceOperation(client, params);
    if (state.savingRecord) throw new ValidationError('a workspace save is still running. check its result first.');
    state.savingRecord = true;
    try {
      return await workspaceOperation(client, params, onProgress);
    } finally {
      state.savingRecord = false;
    }
  }
  if (op === 'ctx_list') {
    const visible = c => !isChatSyncSlot(c.slot) && (owner || (!isLocalOnlyContext(c) && !isHiddenAgentReadSlot(c.slot)));
    if (typeof client._collectContexts === 'function') return client.listContexts({ ...params, filter: visible });
    const res = await client.listContexts({ ...params, page: 1, limit: Number.MAX_SAFE_INTEGER });
    return paginateFiltered(res, 'contexts', visible, params.page, params.limit, 25);
  }
  if (op === 'ctx_get' || op === 'ctx_raw') {
    checkSlot(params.slot, owner);
    const raw = op === 'ctx_raw' ? await client.getRawContext(params.slot) : null;
    const dec = () =>
      client._decryptContextRecord
        ? client._decryptContextRecord(raw, 'headers')
        : client.getContext(params.slot, { mode: 'headers' });
    const rec = op === 'ctx_raw' ? (raw ? await dec() : null) : await client.getContext(params.slot);
    const label = owner ? rec?.slot || params.slot : params.slot;
    checkSlot(rec?.slot, owner, false, label);
    if (!owner && isLocalOnlyContext(rec)) throw new AuthError(`context "${label}" is marked local-only`);
    return op === 'ctx_raw' ? raw : rec;
  }
  if (op === 'ctx_put') {
    checkSlot(params.slot, owner, true);
    const slot = normalizeSlotName(params.slot);
    const existing = await client.getContext(slot, { cidFallback: false, mode: 'headers' });
    checkSlot(existing?.slot, owner, true, params.slot);
    if (!owner && existing?.locked) throw new AuthError('protected workspace slot');
    if (!owner && isLocalOnlyContext(existing)) throw new AuthError(`context "${params.slot}" is marked local-only`);
    if (owner) {
      const keepLocal = params.archive && params.tags === undefined && isLocalOnlyContext(existing);
      return client.putContext(keepLocal ? { ...params, tags: existing.tags } : params);
    }
    const { title, body, summary, tags, agent, pin, archive } = params;
    if (list(tags).some(t => String(t).trim().toLowerCase() === LOCAL_ONLY_TAG))
      throw new AuthError('cloud agents cannot apply the local-only tag');
    const rev = existing?.rev ?? 0;
    const expectedRev = params.expectedRev ?? rev;
    if (!Number.isSafeInteger(expectedRev) || expectedRev < 0 || expectedRev !== rev)
      throw new ValidationError('context revision changed');
    return client.putContext({ slot, title, body, summary, tags, agent, pin, archive, expectedRev });
  }
  if (op === 'cron_record_run') {
    if (!owner) throw new AuthError('owner approval token required');
    if (!params.job || typeof params.job !== 'object') throw new ValidationError('routine record required');
    const [status, agent] = [params.status === 'ok' ? 'ok' : 'error', String(params.agent || 'owner').slice(0, 64)];
    const routines = await recordRoutineResult(client, params.job, status, agent);
    return { ok: true, id: params.job.id, status, count: routines.length };
  }
  if (op === 'handoff_list') {
    if (owner) return client.listHandoffs(params);
    const res = await client.listHandoffs({ ...params, page: 1, limit: Number.MAX_SAFE_INTEGER });
    return paginateFiltered(res, 'handoffs', h => !isLocalOnlyHandoff(h), params.page, params.limit, 25);
  }
  if (op === 'handoff_create') {
    if (!owner) {
      if (params.isPrivate || canonicalAgent(params.toAgent) === 'local')
        throw new AuthError('cloud agents cannot create private or local-only handoffs');
      if (Number(params.ctxCid || 0) > 0) throw new AuthError('cloud agents must reference context slots by name');
      const fields = [params.ctxSlot, params.ctx_slot, params.ctxSlots, params.ctx_slots];
      for (const s of fields.flatMap(list)) {
        const name = String(s).trim();
        if (!name) continue;
        if (isHiddenAgentReadSlot(name)) throw new AuthError('slot "' + name + '" is hidden from agents');
        if (isLocalOnlyContext(await client.getContext(name, { cidFallback: false, mode: 'headers' })))
          throw new AuthError('slot "' + name + '" is marked local-only');
      }
    }
    return await client.createHandoff(params);
  }
  if (['handoff_get', 'handoff_claim', 'handoff_note', 'handoff_status'].includes(op)) {
    const read = op === 'handoff_get';
    if (read || !owner) {
      const job = await client.getHandoff(params.hid, read && params.includeNotes !== false);
      if (!read && (!job || job.locked)) throw new AuthError('handoff unavailable');
      if (!owner && isLocalOnlyHandoff(job)) throw new AuthError(`handoff #${params.hid} is marked local-only`);
      if (read) return job;
    }
    if (op === 'handoff_claim') return client.claimHandoff(params.hid, params);
    if (op === 'handoff_note') return client.addHandoffNote(params.hid, params);
    return client.updateHandoffStatus(params.hid, params.status, params);
  }
  if (op === 'sync_keys') {
    let epochKey = null;
    if (owner && params.enc_key_b64) {
      const [keyBuf, epNum] = [Buffer.from(String(params.enc_key_b64), 'base64'), Number(params.epoch)];
      if (!Number.isInteger(epNum) || epNum <= 0 || keyBuf.length !== 32) {
        keyBuf.fill(0);
        throw new ValidationError('invalid epoch key payload');
      }
      epochKey = { epoch: epNum, key: keyBuf };
    }
    try {
      return await client.syncKeys(undefined, { epochKey });
    } finally {
      epochKey?.key?.fill(0);
    }
  }
  if (op === 'secret_list') {
    if (owner) return client.listSecrets(params);
    const data = await client.listSecrets({ ...params, page: 1, limit: Number.MAX_SAFE_INTEGER, includeArchived: false });
    return paginateFiltered(data, 'secrets', visibleSecret, params.page, params.limit, 30);
  }
  if (op === 'secret_get') {
    if (!owner && params.callerRole !== 'agent') throw new AuthError('owner approval token required for protected secrets');
    const role = owner ? params.callerRole || 'owner' : 'agent';
    let result;
    try {
      result = await client.getSecret(params.name, { callerRole: role });
    } catch (err) {
      if (!owner && err instanceof AuthError && /^\d+$/.test(String(params.name || '').trim()))
        throw new AuthError('access denied: protected secret', { cause: err });
      throw err;
    }
    if (role === 'agent' && result && !visibleSecret(result)) throw new AuthError('access denied: protected secret');
    return result;
  }
  if (op === 'secret_put') {
    if (owner) return client.putSecret(params);
    const scoped = ['cloud', 'local'].includes(params.callerScope) && params.kind === 'secret';
    if (!scoped || typeof params.value !== 'string' || !['owner-only', 'agent-readable'].includes(params.policy))
      throw new AuthError('owner approval token required for vault changes');
    const { name, value, policy, tags, description } = params;
    return client.putSecret({ name, value, policy, tags, description, kind: 'secret', expectedRev: 0 });
  }
  if (op === 'chain_call') {
    if (!owner && (params.rpc_url || params.rpcUrl)) throw new AuthError('only the owner can choose an RPC endpoint');
    const { rpc_url, rpcUrl = rpc_url, ...rest } = params;
    const { chain, wallet, method, params: args } = rest;
    return client.callChain(owner ? { ...rest, rpcUrl } : { chain, wallet, method, params: args, agent: true });
  }
  if (op === 'docs_query')
    return queryDocsCache({ ...params, maxChars: params.max_chars, networkId: client?.network || 'mainnet' });
  if (op === 'privacy_exec') {
    if (!owner) throw new AuthError('agents cannot execute privacy operations directly');
    if (state.privacyRunning) throw new ValidationError('another privacy operation is already running. wait for it to finish.');
    state.privacyRunning = true;
    try {
      const p = { op: params.op, amount: params.amount ?? '', to: params.to || '', outputId: params.output_id || 0 };
      const { prepared } = await client.preparePrivacyAction({
        ...p,
        fromEpoch: params.from_epoch || 0,
        refresh: Boolean(params.refresh),
        includeEncrypted: true
      });
      return await client.executePrivacyAction(prepared, { signal: reqSignal || state.abortController?.signal || null });
    } finally {
      state.privacyRunning = false;
    }
  }
  if (op === 'withdraw') {
    if (!owner) throw new AuthError('agents cannot withdraw funds directly');
    return client.withdrawOct(params.to, params.amount, Boolean(params.isRaw));
  }
  const sub = (o, p = {}) => dispatchRpc(client, state, { op: o, params: p }, false);
  return dispatchProposal(client, state, op, params, owner, sub, reqSignal);
}
