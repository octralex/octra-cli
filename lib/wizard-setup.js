import { labels, invalid, matchesWorkspace, saveRecovery, validator, wipeEvm } from './ui-helpers.js';
import { DEFAULT_WASM, saveDeployment, option, saveJoin, workspaceDescription, reviewOption } from './ui-helpers.js';
import * as setup from './setup-state.js';
import { assertNoConflictingSession, assertWritableStateDir, saveWorkspaceConfig } from './session.js';
import { getEffectiveSettings } from './settings.js';
import { assertRegistryCapacity } from './workspace-registry.js';
import { LocalWorkspaceClient } from './local-client.js';
import { resolvePrivacyForNetwork, Rpc, Signer } from './rpc.js';
import * as files from './recovery.js';
import { resolveNetwork, parseOctRaw, formatOctRaw } from './networks.js';
import { CIRCLE_RE, createVaultV2, generatePassphrase, normalizeWallet, generateWallet } from './crypto.js';
import { AgentCloudClient } from './client.js';
import { waitForFunding } from './wizard-funding.js';
import { readWasmBytes, writeAtomic, readWalletFile, expandHomePath } from './fs-safe.js';
import { verifyRpcNetwork, runStarterNotesFlow, saveBridgeWallet, runRecoveryExportFlow } from './wizard-finish.js';
import { backToWelcome } from './portal.js';
import { AuthError, errorMessage, ProtocolError } from './errors.js';
const backOpt = option('back', 'back');
function importField(title, label, read) {
  const msg = err => title + ': ' + errorMessage(err);
  return { label, validate: validator(v => read(expandHomePath(v)), msg) };
}
async function network(ctx, netName = ctx.presetNetwork, rpcUrl = ctx.presetRpc || '') {
  if (!netName && !rpcUrl) {
    const envNet = String(process.env.OCTRA_NETWORK || '').trim();
    netName = envNet || getEffectiveSettings({ env: process.env }).default_network || 'mainnet';
  }
  const net = (ctx.net = resolveNetwork({ network: netName, rpcUrl }));
  await ctx.run('checking ' + net.id, () => verifyRpcNetwork((ctx.rpc = new Rpc(net.rpc_url)), net));
  return net;
}
export async function joinWorkspace(ctx) {
  const { menu, ask, secret, run, retry, presetNetwork, presetRpc } = ctx;
  const file = option('file', 'restore from recovery file (.octra.json)', 'verifies network, owner and circle');
  const joinOpts = [file, option('manual', 'manual join with circle ID + password'), backOpt];
  const hint = 'local chat, agent logins and folder grants stay on your previous device.';
  const validCid = v => (CIRCLE_RE.test(v) ? '' : 'invalid circle ID');
  let [s, recovery, net, circleId, handle, vaultV2, recoveryRpc] = [0, null, null, '', '', '', ''];
  const readRec = p => {
    const r = files.readRecoveryFile(p);
    if (presetNetwork && r.network !== presetNetwork) invalid('choose a recovery file for ' + presetNetwork);
    recovery = r;
  };
  for (;;) {
    if (s === 0) {
      const mode = await menu('restore or join a circle', joinOpts, {}, hint);
      if (mode === 'back') throw backToWelcome();
      [recovery, net, circleId, handle, vaultV2, recoveryRpc, s] = [null, null, '', '', '', '', mode === 'file' ? 1 : 2];
    } else if (s === 1) {
      const spec = importField('cannot open recovery file', 'recovery file path', readRec);
      if ((await ask('restore from recovery file', spec)) === null) {
        s = 0;
        continue;
      }
      if (recovery?.schema === 'octra-local-recovery') {
        assertRegistryCapacity({ reservedForId: recovery.workspace_id });
        await assertNoConflictingSession('', { action: 'restoring a local workspace' });
        const res = await retry('could not restore local backup', async () => {
          const password = await secret('unlock local backup', {
            fields: [
              ['workspace', recovery.workspace_name || recovery.workspace_id],
              ['workspace ID', recovery.workspace_id],
              ['backup revision', String(recovery.store.write_seq)]
            ]
          });
          if (password === null) return null;
          try {
            return await run('restoring local backup offline', () =>
              LocalWorkspaceClient.restoreLocalRecovery({ record: recovery, password, confirmOverwrite: false })
            );
          } catch (err) {
            if (!err?.details?.existing_write_seq) throw err;
            const [curSeq, bakSeq] = [Number(err.details.existing_write_seq), Number(err.details.backup_write_seq)];
            const older = Number.isFinite(curSeq) && Number.isFinite(bakSeq) && bakSeq < curSeq;
            const warn = older
              ? 'this backup file is older than the local workspace on this device. overwriting will replace newer local changes.'
              : 'this workspace already exists on this device. overwriting will replace its current local data.';
            const fields = {
              workspace: recovery.workspace_name || recovery.workspace_id,
              'workspace ID': recovery.workspace_id,
              'on this device': `revision ${curSeq}`,
              'in backup file': `revision ${bakSeq}`
            };
            const choices = [
              option('back', 'go back', 'keep current local workspace on this device'),
              option('overwrite', 'overwrite local workspace', 'replaces current local data with this backup', true)
            ];
            const ov = await menu('overwrite existing local workspace?', choices, fields, warn);
            if (ov !== 'overwrite') return null;
            return run('restoring local backup offline', () =>
              LocalWorkspaceClient.restoreLocalRecovery({
                record: recovery,
                password,
                confirmOverwrite: true,
                expectedExistingSeq: err.details.existing_write_seq
              })
            );
          }
        });
        if (res === null) {
          s = 1;
          continue;
        }
        saveWorkspaceConfig({
          workspace_mode: 'local',
          workspace_id: res.workspace_id,
          workspace_name: res.workspace_name,
          cloud_name: res.workspace_name,
          network: res.network,
          rpc_url: res.client.rpcUrl,
          handle: res.handle,
          owner: res.owner,
          migrated_circle_id: '',
          setup_complete: true
        });
        return res.client;
      }
      recoveryRpc = '';
      const hasCustom =
        !presetRpc &&
        Boolean(recovery?.rpc_url) &&
        resolveNetwork({ network: recovery.network, rpcUrl: recovery.rpc_url }).custom_rpc;
      if (hasCustom) {
        const defNet = resolveNetwork({ network: recovery.network === 'custom' ? 'mainnet' : recovery.network });
        const customChoice = reviewOption('custom', 'use recovery file custom RPC', recovery.rpc_url);
        const choices = [
          recovery.network !== 'custom' && option('default', 'use default ' + recovery.network + ' RPC', defNet.rpc_url),
          customChoice,
          backOpt
        ].filter(Boolean);
        const fields = { network: recovery.network, 'circle ID': recovery.circle_id, 'recovery RPC': recovery.rpc_url };
        const warn = 'this recovery file specifies a custom RPC endpoint. verify the URL before connecting.';
        const pickRpc = await menu('review recovery RPC endpoint', choices, fields, warn);
        if (pickRpc === 'back') continue;
        if (pickRpc === 'custom') recoveryRpc = recovery.rpc_url;
      }
      s = 2;
    } else if (s === 2) {
      net = await network(ctx, recovery?.network || presetNetwork, presetRpc || recoveryRpc);
      if (net && recovery && net.id !== recovery.network) invalid('network mismatch', ProtocolError);
      s = !net ? (recovery ? 1 : 0) : recovery ? 6 : 3;
    } else if (s === 3) {
      const v = await ask('join a circle', { label: 'circle ID', defaultValue: circleId, validate: validCid });
      [circleId, s] = v === null ? [circleId, 0] : [v, 4];
    } else if (s === 4) {
      const v = await ask('circle handle', { defaultValue: handle || 'owner' });
      [handle, s] = v === null ? [handle, 3] : [v, 5];
    } else if (s === 5) {
      const v = await secret('encrypted recovery vault (optional)', { label: 'vault V2:...', optional: true });
      [vaultV2, s] = v === null ? [vaultV2, 4] : [v, 6];
    } else {
      const [rpcUrl, cid, who] = [net.rpc_url, recovery?.circle_id || circleId, recovery?.handle || handle];
      const v2 = recovery ? recovery.vault_v2 : vaultV2;
      const result = await retry('could not unlock workspace', async () => {
        const fields = Object.entries({ network: net.id, 'RPC endpoint': rpcUrl, circleId: cid, handle: who });
        const password = await secret('unlock workspace', { fields });
        if (password === null) return null;
        const target = { rpcUrl, network: net.id, circleId: cid, password, vaultV2: v2, handle: who };
        const fn = recovery
          ? () => files.verifyRecoveryRestore({ recovery, password, rpcUrl })
          : () => AgentCloudClient.unlock(target);
        return run('unlocking workspace', fn);
      });
      if (result === null) s = recovery ? 1 : 5;
      else {
        const joined = recovery ? result : { client: result, status: await result.getStatus() };
        const live = await assertNoConflictingSession(joined.client.circleId, { action: 'joining a circle' });
        if (live && !matchesWorkspace(live, joined.client))
          throw new AuthError('another workspace session is unlocked. run "octra lock" before joining a circle');
        return (saveJoin(net, joined, recovery || { handle: who, vault_v2: v2 }), joined.client);
      }
    }
  }
}
async function resume({ net, rpc, menu, run }) {
  let state = setup.loadSetupState(net.id);
  while (state?.wallet) {
    const signer = new Signer(rpc, state.wallet);
    const check = await run('checking existing setup', () => setup.reconcileSetupState({ rpc, signer, state }));
    setup.saveSetupState(net.id, (state = check.state));
    const target = { network: net.label, wallet: state.wallet.address, balance: check.balance_oct ?? 'unavailable' };
    const fields = { ...target, 'circle ID': state.circle_id, 'pending tx': check.pending_tx };
    const next =
      check.action === 'wait_receipt'
        ? { check: 'check receipt again' }
        : { resume: 'resume with this wallet', fresh: 'start over with a new wallet' };
    const opts = labels({ ...next, back: 'back', pause: 'pause setup' });
    const selected = await menu('existing setup on ' + net.id, opts, fields, check.summary);
    if (selected === 'back') return 'back';
    if (selected === 'pause') invalid('setup paused');
    if (selected === 'resume') return check;
    if (selected !== 'fresh') continue;
    const backup = setup.setupStatePath(net.id) + '.bak-' + Date.now();
    const choices = [option('cancel', 'keep current setup'), reviewOption('archive', 'archive wallet and start over')];
    const warn = 'funds and pending bridge payments remain at the old address.';
    if ((await menu('start over?', choices, { ...fields, backup, bridge: state.bridge?.hash }, warn)) !== 'archive') continue;
    return (writeAtomic(backup, JSON.stringify(state, null, 2) + '\n'), setup.clearSetupState(net.id), null);
  }
}
async function generated({ menu, interactive, step }) {
  const password = generatePassphrase();
  const [saved, copy] = [reviewOption('continue', 'i saved my password'), reviewOption('copy', 'copy password')];
  let [shown, seen, note] = [!interactive, !interactive, ''];
  for (;;) {
    const toggle = option('show', shown ? 'hide password' : 'show password');
    const choices = interactive ? (seen ? [saved, copy, toggle, backOpt] : [toggle, copy, backOpt]) : [saved, copy, backOpt];
    const hint = 'save separately from your recovery file. reveal only in private.';
    const fields = shown ? { 'workspace password': password } : {};
    const action = await menu(step(3, 'save your password'), choices, fields, hint, [note]);
    if (action === 'back') return null;
    if (action === 'continue') return password;
    if (action === 'show') [shown, seen] = [!shown, true];
    else {
      const r = files.copySingleFieldToClipboard(password);
      [note, seen] = [r.ok ? 'save it now, then clear your clipboard.' : 'clipboard unavailable', seen || r.ok];
    }
  }
}
async function credentials(ctx, check, privacy_class, opts) {
  const { net, ask, secret, menu, step, run, retry } = ctx;
  const { id: network, rpc_url: rpcUrl } = net;
  const saved = check?.state;
  const HANDLE_RE = /^[a-z0-9_-]{2,32}$/i;
  const validHandle = v => (HANDLE_RE.test(v) ? '' : 'use 2-32 letters, digits, _ or -');
  const savedHandle = saved?.handle && HANDLE_RE.test(saved.handle) ? saved.handle : '';
  const validPw = v => (v.length < 12 ? 'password must be at least 12 characters' : '');
  const askPw = () => secret(step(3, 'workspace password'), { validate: validPw });
  let [s, cloudName, handle] = [0, saved?.cloud_name || '', savedHandle];
  let [password, client, wallet] = ['', null, saved?.wallet];
  while (s >= 0 && s < 4) {
    if (s === 0) {
      const nameSpec = { label: 'workspace name', defaultValue: cloudName || 'my octra workspace' };
      const v = saved?.cloud_name || (await ask(step(2, 'name your workspace'), nameSpec));
      [cloudName, s] = v === null ? [cloudName, -1] : [v, 1];
    } else if (s === 1) {
      const spec = { subtitle: 'anyone can read this handle onchain.', defaultValue: handle || 'owner', validate: validHandle };
      const v = savedHandle || (await ask(step(2, 'public handle'), spec));
      [handle, s] = v === null ? [handle, saved?.cloud_name ? -1 : 0] : [v, 2];
    } else if (s === 2 && saved?.steps.init.status === 'confirmed') {
      const circleId = saved.circle_id;
      const ok = await retry('could not open saved circle', async () => {
        if ((password = await askPw()) === null) return false;
        const target = { rpcUrl, network, circleId, password, wallet, handle };
        const existing = await run('checking the saved circle', () => AgentCloudClient.unlock(target));
        if (existing.circleId !== circleId) invalid('the active circle has changed', ProtocolError);
        if (check.action === 'ready') client = existing;
        return true;
      });
      s = ok ? 3 : -1;
    } else if (s === 2) {
      const custom = option('custom', 'enter my own password', 'at least 12 characters');
      const pwOpts = [option('generate', 'generate a password'), custom, backOpt];
      const hint = 'octra cannot recover your circle ID or password. save both separately.';
      const mode = await menu(step(3, 'workspace password'), pwOpts, {}, hint);
      if (mode === 'back') s = savedHandle && saved?.cloud_name ? -1 : savedHandle ? 0 : 1;
      else {
        const pw = mode === 'generate' ? await generated(ctx) : await askPw();
        const match = { label: 'confirm password', validate: v => (v === pw ? '' : 'passwords do not match') };
        if (pw !== null && (mode === 'generate' || (await secret(step(3, 'confirm password'), match)) !== null))
          [password, s] = [pw, 3];
      }
    } else if (wallet) s = 4;
    else {
      const create = option('new', 'generate a new octra wallet', 'saved locally before funding');
      const wOpts = [create, option('import', 'import an existing wallet file'), backOpt];
      const mode = await menu(step(4, 'primary octra wallet'), wOpts);
      if (mode === 'back') s = 2;
      else if (mode === 'new') [wallet, s] = [generateWallet(), 4];
      else {
        const spec = importField('cannot import wallet', 'wallet JSON path', p => (wallet = normalizeWallet(readWalletFile(p))));
        if ((await ask('import octra wallet file', spec)) !== null) s = 4;
      }
    }
  }
  if (s < 0) return null;
  const created_at = new Date().toISOString();
  const initial = saved || { version: 1, wallet, circle_id: '', created_at, steps: setup.defaultSetupSteps() };
  const state = { ...initial, network, rpc_url: rpcUrl, privacy_class, ...opts, cloud_name: cloudName, handle };
  setup.saveSetupState(network, state);
  if (!saved) ctx.ok('wallet backup saved at ' + setup.setupStatePath(network));
  return { password, client, state, cloudName, handle };
}
function reviewPrivacy(ctx, net, steps, feeInfo, privacyClass, opts) {
  const fallback = labels({ continue: 'continue setup', cancel: 'cancel setup' });
  const choices = ctx.interactive ? [option('back', 'back to deployment review')] : fallback;
  const wrap = opts.include_owner_wrap ? 'P-256 + scrypt password wrap' : 'symmetric-only (scrypt)';
  const vault = opts.local_vault ? 'local only' : 'encrypted V2 backup onchain + local';
  const privacy = { network: net.label, encryption: 'AES-256-GCM on this device', 'key wrapping': wrap, 'wallet vault': vault };
  const required = steps.length + ' steps · ~' + feeInfo.required_total_oct + ' OCT';
  const fields = { ...privacy, 'required setup': required, 'starter notes': 'optional · ~' + feeInfo.starter_notes_oct + ' OCT' };
  const sub = ctx.privacyDisplayLabel(privacyClass);
  return ctx.menu('privacy, fees, and public handle', choices, fields, sub, [], 0, ctx.setupPrivacySections || []);
}
export async function createWorkspace(ctx) {
  const { sessionEvm, run, interactive, wasmPath = DEFAULT_WASM } = ctx;
  let [net, creds, deployed, feeInfo] = [null, null, null, null];
  const backNet = () => {
    wipeEvm(sessionEvm);
    throw backToWelcome();
  };
  for (;;) {
    if (!(net ||= await network(ctx))) throw backToWelcome();
    if (net.id !== 'mainnet') wipeEvm(sessionEvm);
    const check = await resume(ctx);
    if (check === 'back' && !backNet()) continue;
    const saved = check?.state;
    const explicit = !!(ctx.privacyExplicit || ctx.privacyClass);
    const privacyClass = saved?.privacy_class || resolvePrivacyForNetwork(ctx.privacyClass || '', net.id, { explicit });
    const include_owner_wrap = !!(ctx.includeOwnerWrap || saved?.include_owner_wrap);
    const opts = { include_owner_wrap, local_vault: !!(ctx.localVault || saved?.local_vault) };
    const steps = setup.requiredSetupSteps(opts);
    feeInfo = await run('estimating setup fees', () => setup.estimateSetupFees(ctx.rpc, wasmPath, opts));
    const review = () => reviewPrivacy(ctx, net, steps, feeInfo, privacyClass, opts);
    if (!saved && !interactive && (await review()) !== 'continue') invalid('setup cancelled');
    if (!(creds = await credentials(ctx, check, privacyClass, opts)) && (saved || !backNet())) continue;
    if ((deployed = await deploy(ctx, { ...creds, steps, opts, feeInfo, review, privacyClass, wasmPath }))) break;
  }
  const [{ client, circle_id: circleId }, { state, cloudName, handle, password }] = [deployed, creds];
  const fields = saveDeployment(net, deployed, { cloudName, handle, owner: state.wallet.address });
  const recovery = files.buildRecoveryRecord(fields);
  const recoveryPath = saveRecovery(files.defaultRecoveryPath(net.id, circleId), recovery);
  setup.clearSetupState(net.id);
  await runRecoveryExportFlow({ ...ctx, recovery, recoveryPath, password });
  await saveBridgeWallet(client, sessionEvm, ctx);
  await runStarterNotesFlow(client, { ...ctx, ...fields, cloudName, feeInfo });
  return client;
}
async function deploy(ctx, c) {
  const { net, sessionEvm, menu, step, interactive } = ctx;
  const { state, steps, opts, client, feeInfo, password, privacyClass, handle, cloudName, wasmPath } = c;
  const [{ include_owner_wrap: includeOwnerWrap, local_vault: localVault }, { wallet }] = [opts, state];
  const [{ address }, { id: network, rpc_url: rpcUrl }] = [wallet, net];
  if (client) {
    assertWritableStateDir();
    assertRegistryCapacity({ reservedForId: client.circleId });
    const live = await assertNoConflictingSession(client.circleId, { action: 'resuming circle setup' });
    if (live && !matchesWorkspace(live, client))
      throw new AuthError('another workspace session is unlocked. run "octra lock" before resuming circle setup');
    const circle_id = client.circleId;
    const vault_v2 = localVault
      ? createVaultV2(wallet, password)
      : (await client.rpc.viewJson(circle_id, 'get_vault', [handle], client.signer))?.vault;
    if (!vault_v2) invalid('could not read recovery vault. resume to check again.', ProtocolError);
    return { client, circle_id, privacy_class: client.privacyClass, vault_v2 };
  }
  const [remaining, floor] = [setup.remainingSetupFees(feeInfo, state.steps, opts), BigInt(parseOctRaw(net.min_fund_oct))];
  const minRaw = remaining.count < steps.length || remaining.raw > floor ? remaining.raw : floor;
  sessionEvm.record = state.bridge?.recipient === address ? state.bridge : null;
  sessionEvm.remember = r => {
    const { bridge: _, ...base } = state;
    setup.saveSetupState(network, r ? { ...base, bridge: { ...r } } : base);
    [state.bridge, sessionEvm.record] = [r ? { ...r } : undefined, r || null];
  };
  for (let showFunding = false; ; showFunding = true) {
    const balance = await waitForFunding(ctx, address, minRaw, showFunding);
    if (balance === null) return null;
    const pending = steps.filter(k => state.steps[k]?.status !== 'confirmed').join(', ');
    const funds = { network: net.label, 'octra address': address, 'confirmed balance': formatOctRaw(balance) + ' OCT' };
    const identity = { 'circle privacy': ctx.privacyDisplayLabel(privacyClass), 'public handle': handle + ' (visible onchain)' };
    const fees = { 'remaining steps': pending, 'estimated fee': '~' + remaining.oct + ' OCT' };
    const fields = { ...funds, ...identity, ...fees, 'balance after fees': '~' + formatOctRaw(balance - remaining.raw) + ' OCT' };
    const confirm = reviewOption('deploy', 'confirm and deploy', 'use OCT on ' + network);
    const choices = [confirm, interactive && option('details', 'privacy and fees'), backOpt, option('pause', 'pause setup')];
    const hint = remaining.count + ' paid transactions. optional starter notes cost extra.';
    let answer;
    while ((answer = await menu(step(6, 'confirm deployment'), choices, fields, hint)) === 'details') await c.review();
    if (answer === 'deploy') break;
    if (answer !== 'back') invalid('setup paused before deployment');
    if (!interactive) return null;
  }
  assertWritableStateDir();
  assertRegistryCapacity();
  await assertNoConflictingSession('', { action: 'deploying a new circle' });
  const wasmBytes = readWasmBytes(wasmPath);
  return ctx.run('setting up your circle', spin => {
    function onStep({ step, status, tx_hash, circle_id }) {
      if (circle_id) state.circle_id = circle_id;
      if (state.steps[step]) state.steps[step] = { status, tx_hash: tx_hash || state.steps[step].tx_hash || '' };
      setup.saveSetupState(network, state);
      spin.update('[' + (steps.indexOf(step) + 1) + '/' + steps.length + '] ' + step + ' ' + status);
    }
    const account = { network, rpcUrl, wallet, wasmBytes, password, privacyClass, includeOwnerWrap, localVault };
    const profile = { name: cloudName, description: workspaceDescription, handle, ownerLabel: handle };
    return AgentCloudClient.deployNew({ ...account, ...profile, resumeState: state, onStep });
  });
}
