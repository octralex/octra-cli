import fs from 'node:fs';
import path from 'node:path';
import { CIRCLE_RE, normalizeWallet } from './crypto.js';
import { formatOctRaw } from './networks.js';
import { writeAtomic, removeIfExists, readWalletFile, readWasmUpgradePayload, readJsonFileIfExists } from './fs-safe.js';
import { isTransientNetworkError, RpcError, ValidationError } from './errors.js';
import { isTxNotFoundReply } from './rpc-core.js';
import { getStateDir } from './session-state.js';
function network(id) {
  const cleanId = String(id || 'devnet')
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9_-]{1,32}$/.test(cleanId)) throw new ValidationError(`invalid network id: ${id}`);
  return cleanId;
}
export const pendingWalletPath = id => path.join(getStateDir(), 'pending-' + network(id) + '.wallet.json');
export const setupStatePath = id => path.join(getStateDir(), 'setup-' + network(id) + '.json');
export function defaultSetupSteps() {
  const pending = () => ({ status: 'pending', tx_hash: '' });
  return { deploy: { ...pending(), circle_id: '' }, init: pending(), member_keys: pending(), vault: pending() };
}
function snapshot(id, state) {
  const steps = { ...defaultSetupSteps(), ...state.steps };
  return { version: 1, network: network(id), ...state, steps, updated_at: new Date().toISOString() };
}
export function loadSetupState(networkId) {
  const file = setupStatePath(networkId);
  const saved = readJsonFileIfExists(file);
  if (!saved.ok || (saved.exists && (!saved.data || typeof saved.data !== 'object' || Array.isArray(saved.data)))) {
    const msg = 'invalid saved setup. keep ' + file + ' and check its last receipt before starting over.';
    throw new ValidationError(msg, { cause: saved.error });
  }
  if (saved.exists) return { ...saved.data, steps: { ...defaultSetupSteps(), ...saved.data.steps } };
  const wallet_path = pendingWalletPath(networkId);
  if (!fs.existsSync(wallet_path)) return null;
  const wallet = normalizeWallet(readWalletFile(wallet_path)),
    wallet_address = wallet.address;
  const empty = { rpc_url: '', privacy_class: '', cloud_name: '', workspace_name: '', handle: '', circle_id: '' };
  const legacy = { wallet, wallet_address, wallet_path, backup_verified: false, funded_raw: '0', legacy_wallet_only: true };
  return snapshot(networkId, { ...empty, starter_notes: {}, ...legacy });
}
export function saveSetupState(networkId, state) {
  const [file, next] = [setupStatePath(networkId), snapshot(networkId, state)];
  writeAtomic(file, JSON.stringify(next, null, 2) + '\n');
  if (state.legacy_wallet_only && fs.existsSync(pendingWalletPath(networkId))) {
    const old = pendingWalletPath(networkId);
    const prior = normalizeWallet(readWalletFile(old));
    if (prior.address === state.wallet?.address) fs.renameSync(old, old + '.migrated-' + Date.now());
  }
  return next;
}
export const clearSetupState = id => removeIfExists(setupStatePath(id));
export function requiredSetupSteps(opts = null) {
  const steps = ['deploy', 'init'];
  if (opts?.include_owner_wrap !== false && opts?.includeOwnerWrap !== false) steps.push('member_keys');
  if (!opts?.local_vault && !opts?.localVault) steps.push('vault');
  return steps;
}
export function remainingSetupFees(fees, steps = {}, opts = null) {
  const all = requiredSetupSteps(opts);
  const pending = all.filter(k => steps[k]?.status !== 'confirmed');
  const raw = pending.reduce((sum, k) => sum + BigInt(k === 'deploy' ? fees.deploy_raw : fees.call_raw), 0n);
  return { raw, oct: formatOctRaw(raw), count: pending.length, total: all.length };
}
export async function estimateSetupFees(rpc, wasmPath, opts = null) {
  const fallbackDeploy = wasmPath && fs.existsSync(wasmPath) ? readWasmUpgradePayload(wasmPath).fallbackOu : 30000 * 16 + 4096;
  const fee = async (op, fallback) => {
    try {
      return BigInt(await rpc.resolveFee(op, fallback));
    } catch (err) {
      if (!isTransientNetworkError(err)) throw err;
      return BigInt(fallback);
    }
  };
  const [deployOu, callOu] = [await fee('deploy_circle', fallbackDeploy), await fee('circle_call', 10000)];
  const initOu = callOu > 2000n ? callOu : 2000n;
  const requiredRaw = deployOu + initOu * BigInt(Math.max(1, requiredSetupSteps(opts).length - 1));
  const fees = { starter_notes_oct: formatOctRaw(initOu * 3n) };
  const required = { required: requiredRaw, required_total: requiredRaw };
  const amounts = { deploy: deployOu, call: initOu, ...required, starter_each: initOu, starter_total: 3n * initOu };
  for (const [name, value] of Object.entries(amounts)) {
    fees[name + '_raw'] = String(value);
    fees[name + '_oct'] = formatOctRaw(value);
  }
  return fees;
}
export async function reconcileSetupState({ rpc, signer, state }) {
  const steps = defaultSetupSteps();
  for (const name of Object.keys(steps)) Object.assign(steps[name], state.steps?.[name]);
  const bal = await rpc.call('octra_balance', [signer.address], 2);
  if (bal?.error && Number(bal.error.code) !== 100) throw new RpcError(bal.error.message || 'balance unavailable');
  const balance_raw = String(bal?.error ? '0' : bal?.result?.balance_raw || '0');
  const next = { ...state, steps, funded_raw: balance_raw };
  const required = requiredSetupSteps(next),
    total_steps = required.length;
  function progress() {
    const confirmed_count = required.filter(k => steps[k].status === 'confirmed').length;
    return { state: next, balance_raw, balance_oct: formatOctRaw(balance_raw), confirmed_count, total_steps };
  }
  function waiting(pending_step) {
    const pending_tx = steps[pending_step].tx_hash;
    const label = pending_step === 'deploy' ? 'deployment' : 'step "' + pending_step + '"';
    const summary = label + ' transaction ' + String(pending_tx).slice(0, 12) + ' is still pending confirmation.';
    return { ...progress(), action: 'wait_receipt', pending_step, pending_tx, summary };
  }
  async function unresolved(step) {
    const { tx_hash } = step;
    if (!tx_hash || step.status === 'confirmed') return false;
    try {
      const deploying = step === steps.deploy;
      const txReply = await rpc.call('octra_transaction', [tx_hash], 2);
      const recReply = !deploying ? await rpc.call('contract_receipt', [tx_hash], 2) : null;
      const [tx, ok] = [txReply?.result, recReply?.result?.success];
      const recMissing = Boolean(recReply) && !recReply.result && (!recReply.error || isTxNotFoundReply(recReply));
      if (typeof ok === 'boolean') step.status = ok ? 'confirmed' : 'failed';
      else if (deploying && tx?.status === 'confirmed') step.status = 'confirmed';
      else if (isTxNotFoundReply(txReply) && (deploying || recMissing)) {
        if (deploying) return 'not_found';
        step.status = 'pending';
        step.tx_hash = '';
        return false;
      } else if (tx?.status && !['pending', 'confirmed'].includes(tx.status)) step.status = 'failed';
      else return true;
      return false;
    } catch (err) {
      if (!isTransientNetworkError(err)) throw err;
      return true;
    }
  }
  const id = next.circle_id || steps.deploy.circle_id;
  const deployState = await unresolved(steps.deploy);
  if (deployState) {
    let info = null;
    let infoMissing = false;
    if (CIRCLE_RE.test(id)) {
      try {
        info = await rpc.circleInfo(id, signer);
        if (!info) infoMissing = true;
      } catch (err) {
        if (err instanceof RpcError && /\bnot[\s_-]?found\b|unknown|does not exist|no such|\b112\b|-32004/i.test(err.message))
          infoMissing = true;
        else if (!(err instanceof RpcError) && !isTransientNetworkError(err)) throw err;
      }
    } else infoMissing = true;
    if (info) steps.deploy.status = 'confirmed';
    else if (deployState === 'not_found' && infoMissing) {
      steps.deploy.status = 'pending';
      steps.deploy.tx_hash = '';
    } else return waiting('deploy');
  }
  if (steps.deploy.status === 'confirmed' && CIRCLE_RE.test(id)) {
    next.circle_id = steps.deploy.circle_id = id;
    const view = (method, arg) => rpc.viewJson(id, method, arg ? [arg] : [], signer);
    const meta = await view('get_meta');
    if (meta?.initialized) {
      if (meta.owner && meta.owner !== signer.address)
        throw new ValidationError('pending circle is owned by a different address');
      steps.init.status = 'confirmed';
      const wraps = (await view('get_epoch_keys', signer.address))?.member_wraps;
      if (Array.isArray(wraps) && wraps.length) steps.member_keys.status = 'confirmed';
      const vault = async who => (await view('get_vault', who))?.exists;
      if ((next.handle && (await vault(next.handle))) || (await vault(signer.address))) steps.vault.status = 'confirmed';
    }
    for (const k of required.slice(1)) if (steps[k].status === 'submitted' && (await unresolved(steps[k]))) return waiting(k);
  }
  const info = progress(),
    count = info.confirmed_count,
    ready = count === total_steps;
  let summary = 'pending wallet found. resume with this wallet or start over.';
  if (ready) summary = 'all ' + total_steps + ' required setup steps are already confirmed onchain.';
  else if (count)
    summary = count + ' of ' + total_steps + ' setup steps confirmed onchain. resume without repeating confirmed steps.';
  return { ...info, summary, action: ready ? 'ready' : 'continue' };
}
