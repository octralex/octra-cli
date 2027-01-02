import { generatePassphrase } from './crypto-kdf.js';
import { errorMessage, ValidationError } from './errors.js';
import { expandHomePath } from './fs-safe.js';
import { LocalWorkspaceClient } from './local-client.js';
import { graduateLocalWorkspace, loadGraduationJournal } from './local-graduate.js';
import { validateHandle, validateWorkspaceName } from './local-store-format.js';
import { formatOctRaw, NETWORKS, parseOctRaw } from './networks.js';
import { fetchOctPrice, formatOctUsd } from './octra-price.js';
import { backToWelcome } from './portal.js';
import * as recoveryApi from './recovery.js';
import { assertNoConflictingSession, assertWritableStateDir, saveWorkspaceConfig } from './session.js';
import { getEffectiveSettings } from './settings.js';
import { option, reviewOption, validator } from './ui-helpers.js';
import { seedStarterContexts } from './wizard-finish.js';
import { assertRegistryCapacity } from './workspace-registry.js';
const backOpt = option('back', 'back');
export const LOCAL_HEADER_CTA = 'local only, back up now';
export const CIRCLE_BACKUP_BRIEFING = Object.freeze([
  ['encrypted on this device first', 'notes, handoffs, secrets, and wallet keys encrypt here before upload.'],
  ['public onchain metadata', 'wallet address, circle ID, handle, timing, record counts, and sizes are public.'],
  ['cost and workspace switch', 'uses OCT, makes the encrypted circle active, and archives the local store.'],
  ['encryption and sync', 'AES-256-GCM and 128 MiB scrypt solo mode by default, multi-device sync, teammates.'],
  ['stays on this device', 'device chat history, agent logins, folder grants, and local-only workspace files.'],
  ['recovery responsibility', 'octra cannot recover your circle ID or password. save both separately.']
]);
async function promptBackupPaused(ui, { msg, addr, circleId = '' }) {
  let note = '';
  for (;;) {
    const fields = [
      ['error', msg],
      circleId && ['deployed circle', circleId],
      ['primary wallet', addr],
      note && ['status', note]
    ].filter(Boolean);
    const act = await ui.pick(
      'encrypted circle backup paused',
      [
        option('retry', 'retry / resume backup', 'resumes cleanly from graduation.json with zero duplicate deploys'),
        option('copy', 'copy wallet address', addr),
        option('stay', 'stay local for now', 'keeps graduation.json intact so /backup resumes later')
      ],
      'your local workspace is safe. resume anytime with /backup.',
      0,
      { fields }
    );
    if (act === 'copy') {
      const r = (ui.copyField || recoveryApi.copySingleFieldToClipboard)(addr);
      note = r.ok ? 'wallet address copied to clipboard' : r.error;
      ui.notify?.(note, !r.ok);
      continue;
    }
    return act === 'retry' ? 'retry' : 'stay';
  }
}
async function promptFundingNeeded(ui, { err, net, addr, rpcUrl }) {
  const pricing = err?.details?.pricing || null;
  const minOct = pricing?.required_oct || NETWORKS[net]?.min_fund_oct || '2';
  const balOct = pricing?.balance_oct || '0';
  const reqRaw = pricing?.required_raw ? BigInt(pricing.required_raw) : BigInt(parseOctRaw(minOct, false));
  const balRaw = pricing?.balance_raw ? BigInt(pricing.balance_raw) : BigInt(parseOctRaw(balOct, false));
  const shortRaw = reqRaw > balRaw ? reqRaw - balRaw : 0n;
  const shortOct = shortRaw > 0n ? formatOctRaw(shortRaw) : '0';
  const recBase = NETWORKS[net]?.recommended_fund_oct || '10';
  const recRaw = BigInt(parseOctRaw(recBase, false));
  const recOct = reqRaw > recRaw ? minOct : recBase;
  const priceUsd = net === 'mainnet' ? (await fetchOctPrice({ network: 'mainnet', rpcUrl }))?.priceUsd || null : null;
  const fmt = oct => oct + ' OCT' + (priceUsd ? ` (${formatOctUsd(oct, priceUsd)})` : '');
  const how =
    net === 'mainnet'
      ? 'send OCT to this wallet or bridge wOCT at https://bridge.octra.org/'
      : 'get free devnet OCT from the octra devnet faucet for this address';
  let note = '';
  for (;;) {
    const fields = [
      ['network', net],
      ['wallet', addr],
      ['current balance', fmt(balOct)],
      ['minimum required', fmt(minOct)],
      shortRaw > 0n && ['needed now', `need ${shortOct} more OCT${priceUsd ? ` (${formatOctUsd(shortOct, priceUsd)})` : ''}`],
      ['recommended', fmt(recOct)],
      note && ['status', note]
    ].filter(Boolean);
    const recHead = reqRaw > recRaw ? `why at least ${recOct} OCT is needed` : `why ${recOct} OCT is recommended`;
    const recBody =
      reqRaw > recRaw
        ? `this workspace needs ${minOct} OCT (need ${shortOct} more OCT) to deploy and copy all records. extra OCT covers future notes and handoffs.`
        : `${recOct} OCT leaves comfortable headroom for ongoing encrypted notes, handoffs, and PVAC privacy ops. backup starts as soon as the exact minimum arrives.`;
    const sections = [
      [recHead, recBody],
      ['how to fund', how]
    ];
    const act = await ui.pick(
      'fund wallet to back up to encrypted circle',
      [
        option('retry', 'check balance and continue', 're-checks balance and deploys your encrypted circle'),
        option('copy', 'copy wallet address', addr),
        option('stay', 'stay local for now', 'back up anytime from 8 settings or /backup')
      ],
      errorMessage(err),
      0,
      { fields, sections }
    );
    if (act === 'copy') {
      const r = (ui.copyField || recoveryApi.copySingleFieldToClipboard)(addr);
      note = r.ok ? 'wallet address copied to clipboard' : r.error;
      ui.notify?.(note, !r.ok);
      continue;
    }
    return act === 'retry';
  }
}
export async function openCircleBackupBriefing(ui) {
  const job = ui.getBackupJob?.();
  if (job?.status === 'running') {
    ui.notify?.('backup already running: ' + (job.stage || 'working'));
    return false;
  }
  if (job?.status === 'complete') {
    let act = null;
    try {
      const choices = [
        job.circleId && option('switch', 'open encrypted circle', job.circleId),
        option('exit', 'exit to workspaces', 'return to workspace list')
      ].filter(Boolean);
      act = await ui.pick(
        'encrypted circle backup complete',
        choices,
        'your local workspace was verified and archived. open your encrypted circle or return to workspaces.',
        0,
        {
          fields: [
            ['circle ID', job.circleId || ''],
            ['recovery file', job.recoveryFile || '']
          ].filter(([, v]) => Boolean(v))
        }
      );
    } catch (err) {
      if (typeof err === 'symbol' || err?.code === 'ERR_CANCELLED') return (ui.quit?.({ mainScreen: true }), true);
      throw err;
    }
    if (act === 'switch' && job.circleId) return (ui.quit?.({ switchTo: job.circleId }), true);
    return (ui.quit?.({ mainScreen: true }), true);
  }
  const client = ui.client;
  const addr = client?.signer?.address || '';
  const diskGrad =
    client?.workspaceMode === 'local' && client.workspaceId && client.paths
      ? loadGraduationJournal(client.workspaceId, client.stateDir)
      : null;
  const resumingPaused = Boolean(job?.status === 'paused' || (diskGrad && !diskGrad.cutover_committed));
  if (resumingPaused && typeof ui.runUpgradeToCircle !== 'function') {
    const resumeAct = await promptBackupPaused(ui, {
      msg: job?.error || 'a previous circle backup was interrupted and can resume safely.',
      addr,
      circleId: job?.circleId || diskGrad?.circle_id || ''
    });
    if (resumeAct !== 'retry') return false;
  } else {
    const choices = [
      option('continue', 'continue to encrypted circle backup', 'reuses your existing local octra wallet'),
      option('stay', 'stay local', 'keep working on this device only')
    ];
    const sub = 'reuses your existing local octra wallet and encrypts everything on this device before upload.';
    const ans = await ui.pick('back up to an encrypted octra circle', choices, sub, 0, { sections: CIRCLE_BACKUP_BRIEFING });
    if (ans !== 'continue') return false;
  }
  if (typeof ui.runUpgradeToCircle === 'function') {
    await ui.runUpgradeToCircle();
    return true;
  }
  if (client?.workspaceMode !== 'local') return false;
  const net = diskGrad?.network || (client.network === 'devnet' ? 'devnet' : 'mainnet');
  const rpcUrl = diskGrad?.rpc_url || (net === client.network ? client.rpcUrl || '' : '');
  const password =
    client.password || (await ui.ask('local workspace password', 'needed to seal encrypted circle keys', { mask: true }));
  if (!password) return false;
  const canBg = typeof ui.startBackgroundBackup === 'function';
  if (resumingPaused && canBg) {
    const progressRef = { fn: null };
    const gradPromise = graduateLocalWorkspace({
      localClient: client,
      password,
      network: net,
      rpcUrl,
      onProgress: m => progressRef.fn?.(m)
    });
    ui.startBackgroundBackup(gradPromise, {
      net,
      addr,
      circleId: diskGrad?.circle_id || job?.circleId || '',
      stage: 'resuming encrypted circle backup',
      onProgressRef: progressRef
    });
    return true;
  }
  for (;;) {
    const progressRef = { fn: m => ui.busy?.(m) };
    let handoffResolve = null;
    const handoffPromise = canBg ? new Promise(r => (handoffResolve = r)) : null;
    const onConfirm = async ({ preflight, pricing, address, rpcUrl: targetRpc }) => {
      const priceUsd =
        net === 'mainnet' ? (await fetchOctPrice({ network: 'mainnet', rpcUrl: targetRpc }))?.priceUsd || null : null;
      const feeUsd = priceUsd ? ` (${formatOctUsd(pricing.required_oct, priceUsd)})` : '';
      const balUsd = priceUsd ? ` (${formatOctUsd(pricing.balance_oct, priceUsd)})` : '';
      const txs = `${preflight.setup_txs} setup, ${preflight.copy_txs} copy`;
      const rows = [
        ['network', net],
        ['rpc', targetRpc],
        ['wallet', address],
        ['transactions', txs],
        ['minimum fee', `${pricing.required_oct} OCT${feeUsd}`],
        ['wallet balance', `${pricing.balance_oct} OCT${balUsd}`]
      ];
      ui.busy?.('');
      if (!(await ui.confirm('deploy and back up to encrypted circle', rows, 'deploy circle')))
        throw new ValidationError('cancelled');
      handoffResolve?.({ started: true });
    };
    try {
      ui.busy?.('checking backup preflight');
      const gradPromise = graduateLocalWorkspace({
        localClient: client,
        password,
        network: net,
        rpcUrl,
        onProgress: m => progressRef.fn?.(m),
        onConfirm
      });
      let res;
      if (handoffPromise) {
        const outcome = await Promise.race([
          handoffPromise,
          gradPromise.then(
            value => ({ done: true, value }),
            err => ({ failed: true, err })
          )
        ]);
        if (outcome.started) {
          ui.busy?.('');
          ui.startBackgroundBackup(gradPromise, { net, addr, onProgressRef: progressRef });
          return true;
        }
        if (outcome.failed) throw outcome.err;
        res = outcome.value;
      } else {
        res = await gradPromise;
      }
      ui.busy?.('');
      await ui.info('encrypted circle backup complete', 'workspace moved to encrypted onchain circle', [
        ['circle ID', res.circle_id],
        ['recovery file', res.recovery_file]
      ]);
      return (ui.quit?.({ switchTo: res.circle_id }), true);
    } catch (err) {
      ui.busy?.('');
      const msg = errorMessage(err);
      if (msg === 'setup cancelled') throw err;
      if (typeof err === 'symbol' || err?.code === 'ERR_CANCELLED' || msg === 'cancelled') return false;
      if (/insufficient OCT for graduation/i.test(msg)) {
        if (await promptFundingNeeded(ui, { err, net, addr, rpcUrl })) continue;
        return false;
      }
      const curGrad = client.workspaceId && client.paths ? loadGraduationJournal(client.workspaceId, client.stateDir) : null;
      const pauseAct = await promptBackupPaused(ui, { msg, addr, circleId: curGrad?.circle_id || '' });
      if (pauseAct === 'retry') continue;
      return false;
    }
  }
}
export async function promptLocalUpgradeCta(ui, featureLabel) {
  const choices = [
    option('backup', 'back up to encrypted circle', 'encrypts and moves your wallet, notes, handoffs, and secrets in one step'),
    option('stay', 'stay local', 'keep working on this device only')
  ];
  const ans = await ui.pick(
    featureLabel + ' requires an encrypted octra circle',
    choices,
    'your local workspace is stored on this device only.',
    0
  );
  return ans === 'backup' ? openCircleBackupBriefing(ui) : false;
}
async function generatedLocalPassphrase({ menu, interactive }) {
  const password = generatePassphrase();
  const [saved, copy] = [reviewOption('continue', 'i saved my password'), reviewOption('copy', 'copy password')];
  let [shown, seen, note] = [!interactive, !interactive, ''];
  for (;;) {
    const toggle = option('show', shown ? 'hide password' : 'show password');
    const choices = interactive ? (seen ? [saved, copy, toggle, backOpt] : [toggle, copy, backOpt]) : [saved, copy, backOpt];
    const hint = 'save separately from your local recovery file. reveal only in private.';
    const fields = shown ? { 'workspace password': password } : {};
    const action = await menu('local setup (step 2 of 3) save your password', choices, fields, hint, [note]);
    if (action === 'back') return null;
    if (action === 'continue') return password;
    if (action === 'show') [shown, seen] = [!shown, true];
    else {
      const r = recoveryApi.copySingleFieldToClipboard(password);
      [note, seen] = [r.ok ? 'save it now, then clear your clipboard.' : 'clipboard unavailable', seen || r.ok];
    }
  }
}
export async function createLocalWorkspace(ctx) {
  const { interactive, ask, secret, menu, run, headless = false } = ctx;
  const settings = getEffectiveSettings({ cli: { network: ctx.presetNetwork || '' }, env: process.env });
  const network = ctx.presetNetwork || settings.default_network || 'mainnet';
  assertWritableStateDir();
  assertRegistryCapacity();
  await assertNoConflictingSession('', { action: 'creating a new workspace' });
  let workspaceName = ctx.presetName || 'my octra workspace';
  let handle = ctx.presetHandle || 'owner';
  let password = ctx.presetPassword || '';
  const [validName, validH] = [validator(v => (validateWorkspaceName(v), '')), validator(v => (validateHandle(v), ''))];
  const validPw = v => (v.length < 12 ? 'password must be at least 12 characters' : '');
  if (headless) {
    [workspaceName, handle] = [validateWorkspaceName(workspaceName), validateHandle(handle)];
    if (!password || password.length < 12)
      throw new ValidationError(
        'non-interactive local init requires a password of at least 12 characters (--password or OCTRA_PASSWORD)'
      );
  } else {
    let s = 0;
    while (s >= 0 && s < 3) {
      if (s === 0) {
        const v = await ask('local setup (step 1 of 3) name your workspace', {
          label: 'workspace name',
          defaultValue: workspaceName,
          validate: validName
        });
        [workspaceName, s] = v === null ? [workspaceName, -1] : [validateWorkspaceName(v), 1];
      } else if (s === 1) {
        const v = await ask('local setup (step 1 of 3) your handle', { label: 'handle', defaultValue: handle, validate: validH });
        [handle, s] = v === null ? [handle, 0] : [validateHandle(v), 2];
      } else {
        const pwOpts = [
          option('generate', 'generate a passphrase', 'high-entropy default'),
          option('custom', 'enter my own passphrase', 'at least 12 characters'),
          backOpt
        ];
        const mode = await menu(
          'local setup (step 2 of 3) passphrase',
          pwOpts,
          {},
          'protects your private notes, secrets, and built-in wallet on this device.'
        );
        if (mode === 'back') s = 1;
        else {
          const pw =
            mode === 'generate'
              ? await generatedLocalPassphrase(ctx)
              : await secret('local setup (step 2 of 3) passphrase', { validate: validPw });
          const match = { label: 'confirm passphrase', validate: v => (v === pw ? '' : 'passwords do not match') };
          if (pw !== null && (mode === 'generate' || (await secret('confirm passphrase', match)) !== null))
            [password, s] = [pw, 3];
        }
      }
    }
    if (s < 0) throw backToWelcome();
  }
  const createFn = () => LocalWorkspaceClient.create({ workspaceName, handle, password, network, rpcUrl: ctx.presetRpc || '' });
  const created = headless ? await createFn() : await run('creating encrypted local workspace', createFn);
  const { client, workspace_id: wid } = created;
  await seedStarterContexts(client, {
    cloudName: workspaceName,
    handle,
    networkId: network,
    rpcUrl: client.rpcUrl,
    owner: client.signer.address,
    workspaceMode: 'local',
    workspaceId: wid
  });
  const wA = { workspace_mode: 'local', workspace_id: wid, workspace_name: workspaceName, cloud_name: workspaceName };
  saveWorkspaceConfig({ ...wA, network, rpc_url: client.rpcUrl, handle, owner: client.signer.address, setup_complete: true });
  const rec = await client.exportLocalRecovery();
  const defRec = ctx.recoveryOut || recoveryApi.defaultRecoveryPath(network, wid);
  let recPath = defRec;
  if (!headless && interactive) {
    const chosen = await ask('local setup (step 3 of 3) point-in-time backup file', {
      label: 'backup file path (.octra.json)',
      defaultValue: defRec
    });
    if (chosen === null) return ((client._localRecoveryPath = ''), client);
    if (chosen) recPath = expandHomePath(chosen);
  }
  const savedPath = recoveryApi.writeRecoveryFile(recPath, rec);
  const verifyFn = () => recoveryApi.verifyRecoveryRestore({ recovery: recoveryApi.readRecoveryFile(savedPath), password });
  const verified = headless ? await verifyFn() : await run('verifying local backup offline', verifyFn);
  if (!verified?.ok) throw new ValidationError('local backup verification failed');
  client._localRecoveryPath = savedPath;
  return client;
}
