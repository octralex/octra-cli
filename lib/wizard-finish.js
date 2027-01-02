import { pendingSetup, reviewOption, option, redactError, wipeEvm, livePrivacy } from './ui-helpers.js';
import { loadLocalConfig, saveWorkspaceConfig } from './session.js';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.js';
import { savePasswordToKeychain, copySingleFieldToClipboard, verifyRecoveryRestore, readRecoveryFile } from './recovery.js';
import { errorMessage, ProtocolError, ValidationError } from './errors.js';
export async function verifyRpcNetwork(rpc, net) {
  if (!net.custom_rpc) return;
  if (!net.chain_id) throw new ProtocolError('select mainnet or devnet explicitly before using a custom RPC endpoint');
  const endpoint = 'custom RPC endpoint ' + net.rpc_url;
  const rt = await rpc.runtimeVersion(true).catch(err => {
    throw new ProtocolError('cannot verify ' + endpoint + ' for ' + net.id + ': ' + errorMessage(err), { cause: err });
  });
  const [actual, expected] = [String(rt?.chain_id || '').trim(), net.chain_id];
  if (!actual) throw new ProtocolError(endpoint + ' returned empty chain_id (expected ' + expected + ')');
  if (actual !== expected)
    throw new ProtocolError(`${endpoint} reports chain "${actual}" (expected "${expected}" for ${net.id})`);
}
export async function seedStarterContexts(client, settings = {}) {
  const { cloudName = 'my octra workspace', handle = 'owner', networkId = 'mainnet', onProgress } = settings;
  const workspaceMode = settings.workspaceMode || client.workspaceMode || 'circle';
  const isLocal = workspaceMode === 'local';
  const useCircle = settings.circleId || client.circleId || '';
  const workspaceId = settings.workspaceId || client.workspaceId || useCircle;
  const [rpcUrl, owner] = [settings.rpcUrl || client.rpcUrl || '', settings.owner || client.signer?.address || ''];
  const privacyClass = livePrivacy(client);
  const pbOpts = { cloudName, networkId, rpcUrl, circleId: useCircle, workspaceMode, workspaceId, handle, owner, privacyClass };
  const playbook = buildAgentsPlaybook(pbOpts);
  const charter = [
    '# ' + cloudName + ' operating charter',
    '',
    '- Read `agents.md` for network, handoff, wallet and tool access rules.',
    '- Save decisions in `memory/decisions` and project state in `projects/<name>`.',
    '- Use encrypted handoffs with a completion condition and verifiable evidence.',
    '- Review transfers with `/send` or `cloud_intent` and get owner approval.',
    '- Store API keys, environment bundles and signing keys in `/secret` or `/wallets`. Keep them out of notes and chat.',
    '- Include `expected_rev` to preserve concurrent changes.'
  ].join('\n');
  const day = new Date().toISOString().slice(0, 10);
  const origin = isLocal ? 'local workspace ' + workspaceId : 'circle ' + useCircle;
  const decisions =
    '# decision log\n\n- ' + day + ': initialized encrypted octra workspace on ' + networkId + ' (' + origin + ').\n';
  const base = { agent: handle, expectedRev: 0 };
  const item = (slot, title, body, tags, summary, pin = true) => ({ slot, title, body, tags, summary, pin, ...base });
  const starterSlots = [
    item('memory/charter', 'workspace operating charter', charter, ['memory', 'pinned'], 'working rules for connected agents'),
    item('memory/decisions', 'decision log', decisions, ['memory', 'decisions'], 'chronological encrypted decisions', false),
    item(AGENTS_PLAYBOOK_SLOT, 'agents.md workspace playbook', playbook, ['agents', 'playbook', 'pinned'], 'shared octra guide')
  ];
  const total = starterSlots.length;
  for (const [i, item] of starterSlots.entries()) {
    const report = status => onProgress?.({ index: i + 1, total, slot: item.slot, status });
    if (await client.getContext?.(item.slot)) {
      report('existing');
      continue;
    }
    report('writing');
    await client.putContext(item);
    report('saved');
  }
  const curCfg = isLocal ? null : loadLocalConfig();
  if (curCfg && pendingSetup(curCfg, useCircle, networkId)) {
    const { pending_setup_circle: _c, pending_setup_network: _n, ...rest } = curCfg;
    saveWorkspaceConfig({ ...rest, setup_complete: true });
  }
  return { saved: total, total };
}
export async function runStarterNotesFlow(client, ctx) {
  const { net, ok, menu, run, feeInfo } = ctx;
  const fee = '~' + (feeInfo?.starter_notes_oct || '0.003') + ' OCT';
  const fields = { '3 encrypted writes': 'memory/charter, memory/decisions, agents.md', 'estimated fee': fee };
  let note = 'share your charter, decision log and agent instructions across devices.';
  for (;;) {
    const seed = reviewOption('seed', 'save missing starter notes', 'charge setup wallet');
    const choices = [seed, option('skip', 'skip for now', '0 OCT')];
    const hint = 'your circle is ready. you can add notes later with /memory new and /playbook.';
    if ((await menu('optional starter notes', choices, fields, hint, [note])) !== 'seed') return;
    try {
      const res = await run('preparing starter notes', spin => {
        const onProgress = ({ index, total, slot, status }) => spin.update(`[${index}/${total}] ${status} ${slot}`);
        return seedStarterContexts(client, { ...ctx, networkId: net.id, rpcUrl: net.rpc_url, onProgress });
      });
      return ok('starter notes ready (' + res.saved + '/' + res.total + ')');
    } catch (err) {
      note = 'starter note write failed: ' + errorMessage(err) + '. retry or skip.';
    }
  }
}
export async function runRecoveryExportFlow(ctx) {
  const { recovery, recoveryPath, password, net, interactive, menu, run, privacyDisplayLabel } = ctx;
  const { circle_id: circleId, owner, handle } = recovery;
  const file = { 'circle ID': circleId, 'recovery file': recoveryPath, network: net.label };
  const fields = { ...file, privacy: privacyDisplayLabel(recovery.privacy_class), 'public handle': handle };
  let [verified, note] = [false, 'verify this file before moving on. the check costs 0 OCT.'];
  for (;;) {
    const choices = [
      !verified && option('verify', 'verify recovery file now', 'read-only check · 0 OCT'),
      verified ? option('continue', 'continue') : reviewOption('continue', 'continue without verifying'),
      process.platform === 'darwin' && reviewOption('keychain', 'save ID and password in macOS keychain'),
      option('copy_circle', 'copy circle ID'),
      option('copy_path', 'copy recovery file path'),
      interactive && option('pause', 'finish here', 'open later with octra')
    ];
    const body = ['octra cannot recover your circle ID or password. save them separately.'];
    const status = verified ? { owner, verified: 'read-only restore passed' } : { verified: 'not tested yet' };
    const action = await menu('recovery file saved', choices, { ...fields, ...status }, note, body);
    if (action === 'pause')
      throw new ValidationError('setup paused. keep your recovery file at ' + recoveryPath + ' and reopen octra later.');
    if (action === 'continue') return;
    if (action === 'keychain') {
      const kc = savePasswordToKeychain({ network: net.id, circleId, password, label: 'octra-' + net.id });
      note = kc.ok ? 'saved to macOS keychain · ' + kc.service + ' · ' + kc.account : 'macOS keychain unavailable: ' + kc.error;
    } else if (action === 'verify') {
      try {
        const opts = { password, rpcUrl: net.rpc_url, expectedOwner: owner, expectedCircleId: circleId };
        const verify = () => verifyRecoveryRestore({ ...opts, recovery: readRecoveryFile(recoveryPath) });
        await run('verifying recovery file on ' + net.id, verify);
        [verified, note] = [true, 'recovery verified on ' + net.id + '.'];
      } catch (err) {
        note = 'verification failed: ' + errorMessage(err);
      }
    } else {
      const result = copySingleFieldToClipboard(action === 'copy_circle' ? circleId : recoveryPath);
      note = result.ok ? 'copied (' + result.method + ')' : 'clipboard unavailable: ' + result.error;
    }
  }
}
export async function saveBridgeWallet(client, sessionEvm, { menu, run, ok }) {
  try {
    if (!sessionEvm.priv32 || !client?.importWallet || client.network !== 'mainnet') return;
    const save = reviewOption('save', 'save in encrypted owner vault', 'paid circle write');
    const choices = [save, option('skip', 'discard from memory')];
    const fields = { 'ethereum address': sessionEvm.address, access: 'owner-only (agents cannot read private keys)' };
    if ((await menu('save ethereum wallet to encrypted vault?', choices, fields)) !== 'save') return;
    try {
      const secretInput = '0x' + sessionEvm.priv32.toString('hex');
      const spec = { name: 'ethereum', chain: 'evm', secretInput, description: 'imported during mainnet bridge onboarding' };
      await run('saving ethereum wallet to encrypted owner vault', () => client.importWallet(spec));
      ok('saved ethereum wallet (' + sessionEvm.address + ') to encrypted vault');
    } catch (err) {
      const hint = 'wallet import failed: ' + redactError(err);
      const body = ['check wallets (tab 2) before trying again. keep your original backup.'];
      await menu('wallet save unconfirmed', [option('continue', 'continue setup')], {}, hint, body);
    }
  } finally {
    wipeEvm(sessionEvm);
  }
}
