import fs from 'node:fs';
import path from 'node:path';
import { CIRCLE_RE, normalizeWallet } from './crypto.mjs';
import { formatOctRaw } from './networks.mjs';
import { writeAtomic } from './rpc.mjs';
import { ensureStateDir, getStateDir } from './session.mjs';

export function pendingWalletPath(networkId) {
  return path.join(getStateDir(), `pending-${String(networkId || 'devnet').toLowerCase()}.wallet.json`);
}

export function setupStatePath(networkId) {
  return path.join(getStateDir(), `setup-${String(networkId || 'devnet').toLowerCase()}.json`);
}

export function defaultSetupSteps() {
  return {
    deploy: { status: 'pending', tx_hash: '', circle_id: '' },
    init: { status: 'pending', tx_hash: '' },
    member_keys: { status: 'pending', tx_hash: '' },
    vault: { status: 'pending', tx_hash: '' }
  };
}

export function loadSetupState(networkId) {
  const file = setupStatePath(networkId);
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        const steps = { ...defaultSetupSteps(), ...(parsed.steps || {}) };
        return { ...parsed, steps };
      }
    } catch {
      throw new Error('saved setup could not be read. keep ' + file + ' and check its last receipt before starting over.');
    }
    throw new Error('invalid saved setup. keep ' + file + ' and check its last receipt before starting over.');
  }
  const pPath = pendingWalletPath(networkId);
  if (fs.existsSync(pPath)) {
    try {
      const w = normalizeWallet(JSON.parse(fs.readFileSync(pPath, 'utf8')));
      return {
        version: 1,
        network: String(networkId || 'devnet').toLowerCase(),
        rpc_url: '',
        privacy_class: '',
        cloud_name: '',
        workspace_name: '',
        handle: '',
        wallet: w,
        wallet_address: w.address,
        wallet_path: pPath,
        backup_verified: false,
        funded_raw: '0',
        circle_id: '',
        steps: defaultSetupSteps(),
        starter_notes: {},
        legacy_wallet_only: true,
        updated_at: new Date().toISOString()
      };
    } catch {}
  }
  return null;
}

export function saveSetupState(networkId, state) {
  ensureStateDir();
  const file = setupStatePath(networkId);
  const next = {
    version: 1,
    network: String(networkId || 'devnet').toLowerCase(),
    ...state,
    steps: { ...defaultSetupSteps(), ...(state?.steps || {}) },
    updated_at: new Date().toISOString()
  };
  writeAtomic(file, JSON.stringify(next, null, 2) + '\n');
  if (state.legacy_wallet_only && fs.existsSync(pendingWalletPath(networkId))) {
    const old = pendingWalletPath(networkId);
    const prior = normalizeWallet(JSON.parse(fs.readFileSync(old, 'utf8')));
    if (prior.address === state.wallet?.address) fs.renameSync(old, old + '.migrated-' + Date.now());
  }
  return next;
}

export function clearSetupState(networkId) {
  const file = setupStatePath(networkId);
  try { fs.unlinkSync(file); } catch {}
}

export function requiredSetupSteps(opts = null) {
  const steps = ['deploy', 'init'];
  const includeMemberKeys = opts?.include_owner_wrap !== false && opts?.includeOwnerWrap !== false;
  const localVault = Boolean(opts?.local_vault || opts?.localVault);
  if (includeMemberKeys) steps.push('member_keys');
  if (!localVault) steps.push('vault');
  return steps;
}

export function remainingSetupFees(fees, steps = {}, opts = null) {
  const all = requiredSetupSteps(opts);
  const pending = all.filter(k => steps[k]?.status !== 'confirmed');
  const raw = pending.reduce((sum, k) => sum + BigInt(k === 'deploy' ? fees.deploy_raw : fees.call_raw), 0n);
  return { raw, oct: formatOctRaw(raw), count: pending.length, total: all.length };
}

export async function estimateSetupFees(rpc, wasmPath, opts = null) {
  const codeBytes = wasmPath && fs.existsSync(wasmPath) ? fs.readFileSync(wasmPath).toString('base64').length : 30000;
  const fallbackDeploy = Math.max(200000, codeBytes * 16 + 4096);
  let deployOu = BigInt(fallbackDeploy);
  let callOu = 10000n;
  try {
    deployOu = BigInt(await rpc.resolveFee('deploy_circle', fallbackDeploy));
  } catch {}
  try {
    callOu = BigInt(await rpc.resolveFee('circle_call', 10000));
  } catch {}
  const initOu = callOu > 2000n ? callOu : 2000n;
  const reqSteps = requiredSetupSteps(opts);
  const callCount = BigInt(Math.max(1, reqSteps.length - 1));
  const requiredRaw = deployOu + initOu * callCount;
  const starterEachRaw = initOu;
  const starterTotalRaw = starterEachRaw * 3n;
  return {
    deploy_raw: deployOu.toString(),
    deploy_oct: formatOctRaw(deployOu),
    call_raw: initOu.toString(),
    call_oct: formatOctRaw(initOu),
    required_raw: requiredRaw.toString(),
    required_oct: formatOctRaw(requiredRaw),
    required_total_raw: requiredRaw.toString(),
    required_total_oct: formatOctRaw(requiredRaw),
    starter_each_raw: starterEachRaw.toString(),
    starter_each_oct: formatOctRaw(starterEachRaw),
    starter_total_raw: starterTotalRaw.toString(),
    starter_total_oct: formatOctRaw(starterTotalRaw),
    starter_notes_oct: formatOctRaw(starterTotalRaw)
  };
}

export async function reconcileSetupState({ rpc, signer, state }) {
  const next = {
    ...state,
    steps: {
      deploy: { ...defaultSetupSteps().deploy, ...(state?.steps?.deploy || {}) },
      init: { ...defaultSetupSteps().init, ...(state?.steps?.init || {}) },
      member_keys: { ...defaultSetupSteps().member_keys, ...(state?.steps?.member_keys || {}) },
      vault: { ...defaultSetupSteps().vault, ...(state?.steps?.vault || {}) }
    }
  };
  let balanceRaw = '0';
  try {
    const bal = await rpc.call('octra_balance', [signer.address], 2);
    if (!bal?.error && bal?.result) {
      balanceRaw = String(bal.result.balance_raw || '0');
    }
  } catch {}
  next.funded_raw = balanceRaw;

  const balanceOct = formatOctRaw(BigInt(balanceRaw || '0'));

  const checkReceipt = async (stepName, isCircleCall) => {
    const st = next.steps[stepName];
    if (!st?.tx_hash || st.status === 'confirmed') return { state: st?.status || 'pending' };
    try {
      const txResp = await rpc.call('octra_transaction', [st.tx_hash], 2);
      const tx = txResp?.result || null;
      if (isCircleCall) {
        const rcptResp = await rpc.call('contract_receipt', [st.tx_hash], 2).catch(() => ({}));
        const r = rcptResp?.result;
        if (r && typeof r === 'object' && typeof r.success === 'boolean') {
          st.status = r.success ? 'confirmed' : 'failed';
          return { state: st.status };
        }
      }
      if (tx?.status === 'confirmed') {
        if (isCircleCall) return { state: 'unknown', tx_hash: st.tx_hash };
        st.status = 'confirmed';
        return { state: 'confirmed' };
      }
      if (tx?.status && tx.status !== 'pending') {
        st.status = 'failed';
        return { state: 'failed' };
      }
      return { state: 'unknown', tx_hash: st.tx_hash };
    } catch {
      return { state: 'unknown', tx_hash: st.tx_hash };
    }
  };

  let circleId = next.circle_id || next.steps.deploy.circle_id || '';
  if (next.steps.deploy.status !== 'confirmed') {
    const depCheck = await checkReceipt('deploy', false);
    if (depCheck.state === 'unknown' && CIRCLE_RE.test(circleId)) {
      const info = await rpc.circleInfo(circleId, signer).catch(() => null);
      if (info) {
        next.steps.deploy.status = 'confirmed';
      } else {
        return {
          state: next,
          balance_raw: balanceRaw,
          balance_oct: balanceOct,
          confirmed_count: 0,
          action: 'wait_receipt',
          pending_step: 'deploy',
          pending_tx: next.steps.deploy.tx_hash,
          summary: `deployment transaction ${String(next.steps.deploy.tx_hash).slice(0, 12)} is still pending confirmation.`
        };
      }
    } else if (depCheck.state === 'unknown') {
      return {
        state: next,
        balance_raw: balanceRaw,
        balance_oct: balanceOct,
        confirmed_count: 0,
        action: 'wait_receipt',
        pending_step: 'deploy',
        pending_tx: next.steps.deploy.tx_hash,
        summary: `deployment transaction ${String(next.steps.deploy.tx_hash).slice(0, 12)} is still pending confirmation.`
      };
    }
  }

  if (next.steps.deploy.status === 'confirmed' && CIRCLE_RE.test(circleId)) {
    next.circle_id = circleId;
    next.steps.deploy.circle_id = circleId;
    const meta = await rpc.viewJson(circleId, 'get_meta', [], signer).catch(() => null);
    if (meta?.initialized) {
      if (meta.owner && meta.owner !== signer.address) {
        throw new Error('pending circle is owned by a different address');
      }
      next.steps.init.status = 'confirmed';
      const ek = await rpc.viewJson(circleId, 'get_epoch_keys', [signer.address], signer).catch(() => null);
      if (Array.isArray(ek?.member_wraps) && ek.member_wraps.length > 0) {
        next.steps.member_keys.status = 'confirmed';
      }
      const vByHandle = next.handle ? await rpc.viewJson(circleId, 'get_vault', [next.handle], signer).catch(() => null) : null;
      const vByOwner = (!vByHandle?.exists) ? await rpc.viewJson(circleId, 'get_vault', [signer.address], signer).catch(() => null) : null;
      if (vByHandle?.exists || vByOwner?.exists) {
        next.steps.vault.status = 'confirmed';
      }
    }
    const reqSteps = requiredSetupSteps(next);
    for (const stepName of reqSteps.filter(k => k !== 'deploy')) {
      if (next.steps[stepName].status === 'submitted' && next.steps[stepName].tx_hash) {
        const res = await checkReceipt(stepName, true);
        if (res.state === 'unknown') {
          const doneSoFar = reqSteps.filter(k => next.steps[k].status === 'confirmed').length;
          return {
            state: next,
            balance_raw: balanceRaw,
            balance_oct: balanceOct,
            confirmed_count: doneSoFar,
            total_steps: reqSteps.length,
            action: 'wait_receipt',
            pending_step: stepName,
            pending_tx: next.steps[stepName].tx_hash,
            summary: `step "${stepName}" transaction ${String(next.steps[stepName].tx_hash).slice(0, 12)} is still pending confirmation.`
          };
        }
      }
    }
  }

  const reqSteps = requiredSetupSteps(next);
  const confirmedCount = reqSteps.filter(k => next.steps[k].status === 'confirmed').length;
  const totalSteps = reqSteps.length;
  return {
    state: next,
    balance_raw: balanceRaw,
    balance_oct: balanceOct,
    confirmed_count: confirmedCount,
    total_steps: totalSteps,
    action: confirmedCount === totalSteps ? 'ready' : 'continue',
    summary: confirmedCount === totalSteps
      ? `all ${totalSteps} required setup steps are already confirmed onchain.`
      : confirmedCount > 0
        ? `${confirmedCount} of ${totalSteps} setup steps confirmed onchain. resume without repeating confirmed steps.`
        : 'pending wallet found. resume with this wallet or start over.'
  };
}
