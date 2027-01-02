import { invalid, labels, saveRecovery, rows, syncRotatedKeyToSession } from './ui-helpers.js';
import { workspaceVault, workspaceRecovery, option as opt, DEFAULT_WASM, upgradeCandidate } from './ui-helpers.js';
import { livePrivacy, runDocsMenu } from './ui-helpers.js';
import { assertWritableStateDir, loadLocalConfig, lockOrRejectForeignSession, saveWorkspaceConfig } from './session.js';
import { sessionCall, updateWorkspaceVault } from './session.js';
import { loadSettings, resetDisplaySettings, setSetting } from './settings.js';
import { findWorkspace, listWorkspaces, upsertWorkspace, workspacePointerFromEntry } from './workspace-registry.js';
import { openCircleBackupBriefing, promptLocalUpgradeCta } from './wizard-local.js';
import { loadGraduationJournal } from './local-graduate-journal.js';
import * as recoveryFile from './recovery.js';
import { AuthError, IoError, errorMessage } from './errors.js';
import { CIRCLE_RE, openVaultV2Async } from './crypto-kdf.js';
import { isOutdatedCircleVersion } from './agent-names.js';
import { formatOctRaw } from './networks.js';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.js';
import { expandHomePath } from './fs-safe.js';
export function systemActions(app, ui) {
  const { client, pick, notify, owner, feed, ask, info, busy, confirm, refresh, liveGuard, switchChatMode } = ui;
  const token = () => (ui.sessionOwnerToken ? ui.sessionOwnerToken(app.session) : ui.ownerToken || process.env.OCTRA_OWNER_TOKEN);
  const password = title => ask(title, 'input is hidden', { mask: true });
  const circle = () => client?.circleId || app.status?.circle_id;
  const isLocal = () => client?.workspaceMode === 'local' || app.workspaceMode === 'local';
  const upgradeToCircle = liveGuard(() =>
    isLocal()
      ? openCircleBackupBriefing(ui)
      : info('octra circle', 'this workspace is already backed up on an octra circle.', [['circle ID', circle()]])
  );
  const recoveryMenu = liveGuard(async () => {
    const [cfg, network] = [loadLocalConfig(), app.network || client.network];
    if (isLocal()) {
      const wid = client.workspaceId;
      const choices = [
        opt('export', 'save local backup file (.octra.json)', 'point-in-time snapshot on this device'),
        opt('circle', 'back up to an encrypted circle', 'end-to-end encrypted backup and multi-device sync'),
        opt('verify', 'verify local backup file offline', 'checks password and ciphertext integrity'),
        opt('copy', 'copy workspace ID', wid)
      ];
      const choice = await pick(
        'local backup and recovery',
        choices,
        'local backup files are point-in-time snapshots on this device.'
      );
      if (choice === 'circle') return openCircleBackupBriefing(ui);
      if (choice === 'copy') {
        const r = recoveryFile.copySingleFieldToClipboard(wid);
        return notify(r.ok ? 'workspace ID copied' : r.error, !r.ok);
      }
      const def = recoveryFile.defaultRecoveryPath(network, wid);
      const file = expandHomePath(await ask('local backup file path', def, { value: def }));
      if (choice === 'verify') {
        const record = recoveryFile.readRecoveryFile(file);
        if (record.schema !== 'octra-local-recovery') invalid('not a local workspace backup file (.octra.json)');
        const pw = await password('local workspace password');
        busy?.('verifying local backup');
        const v = await recoveryFile.verifyRecoveryRestore({ record, password: pw });
        busy?.('');
        return info('local backup verified offline', file, rows({ workspace_id: v.workspace_id, write_seq: v.write_seq }));
      }
      if (choice !== 'export') return;
      busy?.('exporting local backup');
      const rec = await client.exportLocalRecovery();
      const saved = recoveryFile.writeRecoveryFile(file, rec);
      busy?.('');
      return info('local backup saved', saved, rows({ workspace_id: wid, write_seq: rec.store.write_seq }));
    }
    const circleId = circle();
    const keychain = process.platform === 'darwin' && CIRCLE_RE.test(circleId) && 'save circle ID and password in macOS keychain';
    const opts = {
      export: 'save encrypted recovery file without password',
      verify: 'verify restore without switching workspace'
    };
    const choices = labels({ ...opts, keychain, copy_circle: 'copy circle ID only' });
    const choice = await pick('recovery file (.octra.json)', choices, 'keep this file separate from your password.');
    if (choice === 'copy_circle') {
      const r = recoveryFile.copySingleFieldToClipboard(circleId);
      return notify(r.ok ? 'circle ID copied' : r.error, !r.ok);
    }
    const vault = () => workspaceVault(client, cfg, owner, message => feed('error', message));
    if (choice === 'keychain') {
      const [pw, data] = [await password('workspace password to save'), await vault()];
      if (!data) invalid('could not verify password against workspace vault', AuthError);
      await openVaultV2Async(data, pw).catch(cause => {
        throw new AuthError('password did not unlock this workspace vault', { cause });
      });
      const save = ui.saveKeychain || recoveryFile.savePasswordToKeychain;
      const kc = save({ network, circleId, password: pw, label: 'octra-' + network });
      if (!kc.ok) throw new IoError(kc.error || 'keychain save failed');
      return info('saved to macOS keychain', kc.service, rows({ account: kc.account, label: kc.label }));
    }
    const value = recoveryFile.defaultRecoveryPath(network, circleId);
    const file = expandHomePath(await ask('recovery file to ' + choice, value, { value }));
    if (choice === 'verify') {
      const [recovery, pw] = [recoveryFile.readRecoveryFile(file), await password('workspace password for verification')];
      const rpcUrl = recovery.network === network ? client.rpcUrl : '';
      busy?.('verifying recovery file');
      const v = await recoveryFile.verifyRecoveryRestore({ recovery, password: pw, rpcUrl });
      busy?.('');
      v?.client?.wipeKeys?.();
      const fields = rows({ circle_id: v.circle_id, handle: v.handle, key_epoch: v.key_epoch });
      return info('recovery verified', 'read-only restore check passed', fields);
    }
    if (choice !== 'export') return;
    busy?.('exporting recovery file');
    const rec = await workspaceRecovery(client, cfg, network, owner, message => feed('error', message), circleId, app.status);
    busy?.('');
    const meta = rows({ network, circleId, privacy: rec.privacy_class || 'unverified' });
    return info('recovery file saved', saveRecovery(file, rec), meta);
  });
  const syncPrefs = next => {
    const { mouse, show_overview: showOverview, ephemeral_chat: ephemeralChat } = next;
    Object.assign(app, { settings: next, mouse, showOverview, ephemeralChat });
    ui.setMouse?.(mouse);
  };
  const stopRunsAndLock = async (clearUnrestricted = false) => {
    for (const run of app.runs.values()) run.abort();
    Object.assign(app, { folderGrant: null });
    app.runs.clear();
    if (clearUnrestricted) app.unrestrictedAgents.clear();
    if (app.demo) return false;
    const locked = await lockOrRejectForeignSession(client, {
      session: app.session,
      getToken: s => (ui.sessionOwnerToken ? ui.sessionOwnerToken(s) : token())
    });
    if (locked) app.session = null;
    return locked;
  };
  const switchNetwork = liveGuard(async () => {
    const cur = app.network || client?.network || 'mainnet';
    if (!isLocal()) {
      const def = loadSettings().default_network || 'mainnet';
      const alt = def === 'mainnet' ? 'devnet' : 'mainnet';
      const choices = [
        opt('default', 'set default network for new workspaces to ' + alt, 'currently ' + def),
        opt('workspace', 'switch workspace', 'open another mainnet or devnet workspace')
      ];
      const act = await pick('network (' + cur + ')', choices, 'this circle is deployed on ' + cur + '.');
      if (act === 'workspace') return workspaceMenu();
      return act === 'default' && ((app.settings = setSetting('default_network', alt)), notify('default network set to ' + alt));
    }
    const choices = [
      opt('mainnet', 'mainnet (real OCT)', cur === 'mainnet' ? 'active' : 'switch to mainnet'),
      opt('devnet', 'devnet (test OCT)', cur === 'devnet' ? 'active' : 'switch to devnet')
    ];
    const nextNet = await pick(
      'octra network',
      choices,
      'switch active network for this local workspace',
      cur === 'mainnet' ? 1 : 0
    );
    if (!nextNet || nextNet === cur) return;
    busy?.('switching network to ' + nextNet);
    const hadSession = await stopRunsAndLock();
    await client.setNetwork(nextNet);
    const [cfg, entry] = [loadLocalConfig(), findWorkspace(client.workspaceId)];
    const wsName = entry?.workspace_name || app.workspace || 'my octra workspace';
    const wsMeta = { workspace_mode: 'local', workspace_id: client.workspaceId, workspace_name: wsName, cloud_name: wsName };
    const netMeta = { network: nextNet, rpc_url: client.rpcUrl, handle: client.handle, owner: client.signer.address };
    const activeId = cfg.workspace_mode === 'local' ? cfg.workspace_id : cfg.circle_id || cfg.workspace_id;
    if (!activeId || activeId === client.workspaceId) saveWorkspaceConfig({ ...wsMeta, ...netMeta, setup_complete: true });
    else upsertWorkspace({ ...wsMeta, ...netMeta });
    app.settings = setSetting('default_network', nextNet);
    Object.assign(app, { network: nextNet, status: null, stealthOutputs: [] });
    for (const m of [app.balances, app.tokens, app.txHistory]) m.clear();
    if (hadSession && ui.respawnSession) await (await ui.respawnSession(client), ui.poll?.());
    await refresh(false, false);
    return notify('switched to ' + nextNet);
  });
  const workspaceMenu = liveGuard(async () => {
    const all = listWorkspaces().filter(w => !w.migrated_circle_id);
    if (!all.length) return info('workspaces', 'no registered workspaces yet');
    const curId = client?.workspaceId || circle() || '';
    const choices = all.map(w =>
      opt(w.workspace_id, w.workspace_name + (w.workspace_id === curId ? ' (active)' : ''), `${w.workspace_mode}, ${w.network}`)
    );
    const selected = await pick('switch workspace', choices, 'folder grants reset on switch');
    const target = selected && selected !== curId ? all.find(w => w.workspace_id === selected) : null;
    if (!target) return;
    await stopRunsAndLock(true);
    saveWorkspaceConfig(workspacePointerFromEntry(target));
    return ui.quit({ switchTo: target.workspace_id });
  });
  const activateSetting = async o => {
    const toggle = (key, field, label) => {
      if (app.demo) {
        app[field] = !app[field];
        if (field === 'mouse') ui.setMouse?.(app.mouse);
        else ui.draw?.();
        return notify(label + ' ' + (app[field] ? 'on' : 'off'));
      }
      const next = setSetting(key, !app[field]);
      return (syncPrefs(next), notify(label + ' ' + (next[key] ? 'on' : 'off')));
    };
    const ttl = liveGuard(async () => {
      const cur = String(loadSettings().session_ttl_sec);
      const val = await ask('session timeout in seconds (60-86400)', cur, { value: cur });
      return (
        (app.settings = setSetting('session_ttl_sec', val, { fromCli: true })),
        notify('session timeout set to ' + app.settings.session_ttl_sec + 's')
      );
    });
    const ephemeral = liveGuard(
      async () => (await switchChatMode(app.ephemeralChat ? 'device' : 'memory-only'), (app.settings = loadSettings()))
    );
    const reset = liveGuard(async () => {
      if (app.ephemeralChat && !(await switchChatMode('device'))) return;
      syncPrefs(resetDisplaySettings());
      return notify('display preferences reset to defaults');
    });
    const nav = {
      network: switchNetwork,
      backup_circle: upgradeToCircle,
      recovery: recoveryMenu,
      exit_workspace: async () => (await stopRunsAndLock(true), ui.quit({ mainScreen: true })),
      workspace: workspaceMenu,
      default_agent: liveGuard(() => ui.submit('/agent')),
      local_model: liveGuard(() => ui.localMenu()),
      mouse: () => toggle('mouse', 'mouse', 'mouse scrolling'),
      overview: () => toggle('show_overview', 'showOverview', 'home overview'),
      ttl,
      ephemeral,
      reset
    };
    const sec = {
      upgrade: upgradeCircle,
      members: showMembers,
      password: liveGuard(changePassword),
      rotate: liveGuard(rotate),
      lock
    };
    return { ...nav, ...sec, reset_devices: liveGuard(ui.resetAllDevicesChat) }[o?.id]?.();
  };
  const showMembers = liveGuard(async () => {
    if (isLocal()) return promptLocalUpgradeCta(ui, 'circle members');
    busy?.('loading circle members');
    const res = await client.listAllMembers();
    busy?.('');
    return info(
      'circle members',
      '',
      res.members.map(m => [m.allowed ? m.role || 'member' : 'revoked', m.addr])
    );
  });
  const blockIfPausedBackup = () => {
    const grad = isLocal() && client?.workspaceId ? loadGraduationJournal(client.workspaceId, client.stateDir) : null;
    if ((!grad || grad.cutover_committed) && app.backupJob?.status !== 'running') return null;
    const cid = grad?.circle_id || app.backupJob?.circleId || 'not deployed yet';
    return info('backup in progress or paused', 'finish or abort /backup before changing password or rotating keys.', [
      ['circle ID', cid]
    ]);
  };
  async function changePassword() {
    const blocked = blockIfPausedBackup();
    if (blocked) return blocked;
    const pw = await password('new workspace password');
    if (pw.length < 12) invalid('use at least 12 characters');
    if (pw !== (await password('repeat password'))) invalid('passwords do not match');
    assertWritableStateDir();
    const saveVault = v2 => !isLocal() && v2 && updateWorkspaceVault(circle(), v2, client.shardChain);
    let res;
    busy?.('updating workspace password');
    try {
      res = await client.changePassword(pw, { onPasswordCommitted: ({ vault_v2 }) => saveVault(vault_v2) });
    } catch (err) {
      busy?.('');
      saveVault(err?.details?.vault_v2);
      return info('password not changed', errorMessage(err));
    } finally {
      busy?.('');
    }
    saveVault(res?.vault_v2);
    let syncFailed = false;
    if (isLocal()) {
      await ui.poll?.().catch(err => feed('error', errorMessage(err)));
      if (app.session) {
        const owner_token = token();
        try {
          await syncRotatedKeyToSession(client, app.session.session_id, owner_token, res.key_epoch);
        } catch (err) {
          syncFailed = true;
          feed('error', 'local daemon key sync failed, locking session: ' + errorMessage(err));
          await stopRunsAndLock().catch(e => feed('error', errorMessage(e)));
        }
      }
    }
    await refresh(false, false).catch(err => feed('error', 'workspace refresh failed: ' + errorMessage(err)));
    const msg = syncFailed
      ? 'your new password is active, but local daemon sync failed so the session was locked. export a fresh backup with /recovery.'
      : 'your new password is now active. export a fresh backup with /recovery.';
    return info('password changed', msg);
  }
  async function rotate() {
    const blocked = blockIfPausedBackup();
    if (blocked) return blocked;
    const local = isLocal();
    const revokeAddr = local ? '' : await ask('rotate workspace key', 'optional address to revoke', { optional: true });
    const details = local ? [['scope', 'local workspace encryption key']] : [['revoke', revokeAddr || 'no one']];
    if (!(await confirm('rotate workspace key', details, 'rotate key'))) return;
    busy('rotating workspace key');
    const res = await client.rotateKeyEpoch({ revokeAddr });
    if (res.warning) feed('error', res.warning);
    let warning = res.warning ? 'key rotated · see warning in chat' : 'workspace key rotated to epoch ' + res.key_epoch;
    let failed = false;
    await ui.poll?.().catch(err => feed('error', errorMessage(err)));
    if (app.session) {
      const owner_token = token();
      try {
        if (!owner_token) invalid('owner token unavailable', AuthError);
        await syncRotatedKeyToSession(client, app.session.session_id, owner_token, res.key_epoch);
      } catch (err) {
        [failed, warning] = [true, 'session sync failed: run octra lock and reopen · epoch ' + res.key_epoch];
        feed('error', 'local session sync failed: ' + errorMessage(err));
        if (isLocal()) await stopRunsAndLock().catch(e => feed('error', errorMessage(e)));
      }
    }
    await refresh(false, false).catch(err => feed('error', 'workspace refresh failed: ' + errorMessage(err)));
    notify(warning, failed || !!res.warning);
  }
  async function lock() {
    app.folderGrant = null;
    app.unrestrictedAgents.clear();
    if (!app.demo) {
      await ui.poll();
      if (app.session) {
        try {
          await sessionCall('lock', { session_id: app.session.session_id, owner_token: token() });
        } catch (err) {
          if (!['ENOENT', 'ECONNREFUSED'].includes(err?.code)) throw err;
        }
      } else if (/another workspace/i.test(app.errors.approvals || '')) invalid(app.errors.approvals, AuthError);
    }
    ui.quit();
  }
  const upgradeCircle = liveGuard(async () => {
    if (isLocal()) return promptLocalUpgradeCta(ui, 'circle program upgrade');
    const st = (await client.getStatus?.()) || app.status;
    if (st) app.status = st;
    const { version, owner } = st?.meta || {};
    if (!owner || owner !== client.signer?.address) invalid('only the circle owner can upgrade the circle program', AuthError);
    if (!/^octracloud-wasm\/\d+\.\d+(?:\.\d+)?$/.test(version))
      return info('circle program · version unknown', 'refresh circle status first');
    if (!isOutdatedCircleVersion(version)) return info('circle program · up to date', 'already running ' + version);
    const file = ui.wasmPath || DEFAULT_WASM,
      payload = upgradeCandidate(file),
      target = payload.version;
    let fee = payload.fallbackOu;
    try {
      if (client.rpc?.resolveFee) fee = await client.rpc.resolveFee('circle_program_update', fee);
    } catch (err) {
      feed('error', 'using fallback upgrade fee: ' + errorMessage(err));
    }
    const artifact = { version, target, file, sha256: payload.sha256, fee: formatOctRaw(fee) + ' OCT' };
    const details = rows({ circle: circle(), network: app.network, ...artifact });
    if (!(await confirm('upgrade circle program', details, 'upgrade program', 'replace circle WASM in place', { review: true })))
      return;
    busy('upgrading circle program');
    const { tx_hash, epoch } = await client.upgradeProgram(payload);
    try {
      await refresh(false, false);
      if (app.status?.meta?.version !== target && client.getStatus) app.status = await client.getStatus();
    } catch (err) {
      feed('error', 'upgrade verification failed: ' + errorMessage(err));
    }
    const verified = app.status?.meta?.version === target;
    const title = verified ? 'circle program upgraded' : 'circle program upgrade · pending verification';
    feed('octra', title + ' · ' + target + ' · ' + (tx_hash || ''));
    const next = verified ? 'press enter on any locked legacy record to migrate it' : 'run /refresh to confirm the upgrade';
    return info(title, next, rows({ circle: circle(), version: app.status?.meta?.version, target, receipt: tx_hash, epoch }));
  });
  const docsMenu = (raw = '') => runDocsMenu(app, ui, raw);
  async function playbook() {
    const [slot, existing] = [AGENTS_PLAYBOOK_SLOT, app.memory.find(n => n.slot === AGENTS_PLAYBOOK_SLOT)];
    const syncLabel = isLocal() ? 'sync to workspace' : 'sync to circle';
    const opts = labels({ open: existing && 'open stored playbook', preview: 'preview default', sync: syncLabel });
    const choice = await pick('agents.md playbook', opts, 'pinned and shared with connected agents');
    if (choice === 'open') return ui.open('memory', slot);
    const workspace = {
      cloudName: app.workspace,
      networkId: app.network,
      rpcUrl: client?.rpcUrl,
      circleId: circle(),
      workspaceMode: isLocal() ? 'local' : 'circle',
      workspaceId: client?.workspaceId || circle()
    };
    const privacyClass = livePrivacy(client, app.status);
    const body = buildAgentsPlaybook({ ...workspace, handle: owner, owner: client?.signer?.address, privacyClass });
    if (choice === 'preview') return info(slot, body);
    if (app.demo) return ui.previewOnly(slot);
    if (await confirm('save agents.md', [['pinned', 'yes']], 'save')) {
      const tags = ['agents', 'playbook', 'pinned'];
      return ui.writeNote({ ...existing, slot, title: 'agents.md workspace playbook', tags, pinned: true, body }, existing);
    }
  }
  const core = { recoveryMenu, activateSetting, switchNetwork, lock, upgradeCircle };
  return { ...core, docsMenu, playbook, showMembers, workspaceMenu, upgradeToCircle };
}
