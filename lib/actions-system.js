import { invalid, labels, items, saveRecovery, rows, syncConsent, docsCircle, syncRotatedKeyToSession } from './ui-helpers.js';
import { workspaceVault, option as opt, DEFAULT_WASM, upgradeCandidate, livePrivacy, parseSyncCapOu } from './ui-helpers.js';
import { assertWritableStateDir, loadLocalConfig, updateWorkspaceVault, sessionCall } from './session.js';
import * as recoveryFile from './recovery.js';
import { AuthError, IoError, errorMessage } from './errors.js';
import { CIRCLE_RE, openVaultV2Async } from './crypto-kdf.js';
import { isOutdatedCircleVersion } from './agent-names.js';
import { formatOctRaw } from './networks.js';
import { DEFAULT_CHAT_SYNC_CAP_OU } from './chat-sync.js';
import { buildOctraDocsReference } from './octra-docs.js';
import { queryDocsCache, syncOctraDocs, getDocsCacheStatus, listCachedDocs } from './docs-sync.js';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.js';
import { expandHomePath } from './fs-safe.js';
export function systemActions(app, ui) {
  const { client, pick, notify, owner, feed, ask, info, busy, wallet, confirm, refresh, liveGuard, switchChatMode } = ui;
  const token = () => (ui.sessionOwnerToken ? ui.sessionOwnerToken(app.session) : ui.ownerToken || process.env.OCTRA_OWNER_TOKEN);
  const password = title => ask(title, 'input is hidden', { mask: true });
  const circle = () => client?.circleId || app.status?.circle_id;
  const recoveryMenu = liveGuard(async () => {
    const [cfg, circleId, network] = [loadLocalConfig(), circle(), app.network || client.network];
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
      const { circle_id, handle, key_epoch } = await recoveryFile.verifyRecoveryRestore({ recovery, password: pw, rpcUrl });
      return info('recovery verified', 'read-only restore check passed', rows({ circle_id, handle, key_epoch }));
    }
    if (choice !== 'export') return;
    const address = client.signer?.address || app.status?.address || (cfg.circle_id === circleId ? cfg.owner : '');
    const privacyClass = livePrivacy(client, app.status);
    const target = { rpcUrl: client.rpcUrl, network, circleId, handle: owner, owner: address };
    const saved = saveRecovery(file, recoveryFile.buildRecoveryRecord({ ...target, privacyClass, vaultV2: await vault() }));
    return info('recovery file saved', saved, rows({ network, circleId, privacy: privacyClass || 'unverified' }));
  });
  const settings = liveGuard(() => {
    const choices = [
      ['recovery', 'recovery file', recoveryMenu],
      ['upgrade', 'upgrade circle program', upgradeCircle],
      ['members', 'circle members', showMembers],
      ['withdraw', 'send from primary wallet', () => wallet.send(app.wallets.find(w => w.is_primary))],
      ['password', 'change workspace password', changePassword],
      ['rotate', 'rotate workspace key', rotate],
      ['reset_devices', 'reset chat on all devices', ui.resetAllDevicesChat],
      ['lock', 'lock session and quit', lock]
    ];
    return ui.menuDispatch('workspace settings', choices, circle());
  });
  const showMembers = async () => {
    const list = (await client.listAllMembers()).members.map(m => [m.allowed ? m.role || 'member' : 'revoked', m.addr]);
    return info('circle members', '', list);
  };
  async function changePassword() {
    const pw = await password('new workspace password');
    if (pw.length < 12) invalid('use at least 12 characters');
    if (pw !== (await password('repeat password'))) invalid('passwords do not match');
    assertWritableStateDir();
    const saveVault = v2 => v2 && updateWorkspaceVault(circle(), v2, client.shardChain);
    let res;
    try {
      res = await client.changePassword(pw, { onPasswordCommitted: ({ vault_v2 }) => saveVault(vault_v2) });
    } catch (err) {
      saveVault(err?.details?.vault_v2);
      throw err;
    }
    saveVault(res?.vault_v2);
    return notify('password changed · refresh your recovery file with /recovery');
  }
  async function rotate() {
    const revokeAddr = await ask('rotate workspace key', 'optional address to revoke', { optional: true });
    if (!(await confirm('rotate workspace key', [['revoke', revokeAddr || 'no one']], 'rotate key'))) return;
    busy('rotating workspace key');
    const res = await client.rotateKeyEpoch({ revokeAddr });
    if (res.warning) feed('error', res.warning);
    let warning = res.warning ? 'key rotated · see warning in chat' : 'workspace key rotated to epoch ' + res.key_epoch;
    let failed = false;
    if (app.session) {
      const owner_token = token();
      try {
        if (!owner_token) invalid('owner token unavailable', AuthError);
        await syncRotatedKeyToSession(client, app.session.session_id, owner_token, res.key_epoch);
      } catch (err) {
        [failed, warning] = [true, 'session sync failed: run octra lock and reopen · epoch ' + res.key_epoch];
        feed('error', 'local session sync failed: ' + errorMessage(err));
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
  const chatSyncMenu = liveGuard(async (raw = '') => {
    const sync = app.chatSync;
    if (!sync) invalid('chat sync requires an unlocked circle session', AuthError);
    const st = sync.getStatus();
    const [sub, ...args] = raw.trim().toLowerCase().split(/\s+/);
    const [tail, value] = [args.join(' '), formatOctRaw(st.max_budget_ou || DEFAULT_CHAT_SYNC_CAP_OU)];
    const cap = async () => parseSyncCapOu(tail || (await ask('spending cap in OCT', 'at least 0.001 OCT', { value })));
    if (sub === 'cap') {
      sync.setBudgetCap(await cap(), { resume: true });
      return notify('chat sync cap updated');
    }
    let mode = { off: 'device', device: 'device', 'memory-only': 'memory-only', ephemeral: 'memory-only' }[sub];
    if (['enable', 'on', 'mode'].includes(sub) || (!sub && st.mode !== 'sync')) {
      if (tail) parseSyncCapOu(tail);
      const syncLbl = 'encrypted circle sync (paid writes)';
      const modes = { sync: syncLbl, device: 'this device only (free)', 'memory-only': 'memory-only (no disk)' };
      mode = await pick('chat persistence mode', labels(modes));
    }
    if (mode === 'sync') {
      const capOu = await cap();
      const hint = 'eligible new turns sync in the background. enable separately on each device.';
      const ok = await confirm('enable encrypted circle chat sync', syncConsent(capOu), 'enable encrypted sync', hint);
      if (!ok) return;
      if (await switchChatMode(mode, { maxBudgetOu: capOu })) notify('encrypted circle chat sync enabled');
      return;
    }
    if (mode) return switchChatMode(mode);
    if (sub === 'status')
      return info('chat sync · ' + st.badge, st.pause_reason || '', rows({ ...st, inflight: st.inflight?.tx_hash }));
    if (sub === 'pause') sync.pause('paused by owner');
    else if (['retry', 'resume'].includes(sub)) sync.resume({ retryUnknown: sub === 'retry' });
    else if (['now', 'pull', 'flush'].includes(sub)) {
      busy('syncing encrypted chat');
      await (await sync.pull(), sync.flush());
    } else if (sub === 'older') {
      const r = await sync.loadOlderPage();
      return notify(r.ok ? 'loaded ' + r.messages.length + ' messages' : r.reason);
    } else {
      const menu = items(`now ${st.paused ? 'resume' : 'pause'} retry cap older status mode`);
      return chatSyncMenu(await pick('chat sync · ' + st.badge, menu, st.pause_reason));
    }
    notify('chat sync · ' + sync.getStatus().badge);
  });
  async function docsMenu(raw = '') {
    const [[sub, ...args], networkId, rpcUrl] = [raw.trim().split(/\s+/), app.network, client?.rpcUrl];
    const [tail, title] = [args.join(' '), 'octra docs · ' + sub];
    if (sub === 'sync' || sub === 'refresh') {
      busy('syncing octra docs');
      const result = await syncOctraDocs({ rpcUrl, force: true, minIntervalMs: 0 });
      return !result.ok ? notify(result.error || 'docs sync failed', true) : info(title, result.source, rows(result));
    }
    if (sub === 'status') return info(title, '', rows(getDocsCacheStatus()));
    if (sub === 'circle') {
      const target = tail || (await ask('official docs circle ID', 'oct... or clear'));
      if (!target) invalid('invalid circle ID');
      docsCircle(target);
      return notify('docs source updated');
    }
    if (['search', 'find', 'ls', 'list', 'browse'].includes(sub)) {
      const query = ['search', 'find'].includes(sub) ? tail || (await ask('search octra docs', 'keyword')) : '';
      const pages = query ? queryDocsCache({ action: 'search', query, networkId }).matches : listCachedDocs({ networkId }).pages;
      if (!pages.length) return info(title, 'no matches');
      const options = pages.map(p => opt(p.slug, p.title, p.route));
      return docsMenu('get ' + (await pick(title, options)));
    }
    if (['get', 'read'].includes(sub)) {
      const doc = queryDocsCache({ action: 'get', page: tail || (await ask('open doc page', 'slug or route')), networkId });
      return info('octra docs · ' + doc.title, doc.body, rows({ url: doc.url, source: doc.source, commit: doc.commit }));
    }
    if (sub === 'ref')
      return info('octra docs', buildOctraDocsReference({ networkId, rpcUrl, cacheStatus: getDocsCacheStatus() }));
    return docsMenu(await pick('octra docs', items('sync search browse ref circle status')));
  }
  async function playbook() {
    const [slot, existing] = [AGENTS_PLAYBOOK_SLOT, app.memory.find(n => n.slot === AGENTS_PLAYBOOK_SLOT)];
    const opts = labels({ open: existing && 'open stored playbook', preview: 'preview default', sync: 'sync to circle' });
    const choice = await pick('agents.md playbook', opts, 'pinned and shared with connected agents');
    if (choice === 'open') return ui.open('memory', slot);
    const workspace = { cloudName: app.workspace, networkId: app.network, rpcUrl: client?.rpcUrl, circleId: circle() };
    const privacyClass = livePrivacy(client, app.status);
    const body = buildAgentsPlaybook({ ...workspace, handle: owner, owner: client?.signer?.address, privacyClass });
    if (choice === 'preview') return info(slot, body);
    if (app.demo) return ui.previewOnly(slot);
    if (await confirm('save agents.md', [['pinned', 'yes']], 'save')) {
      const tags = ['agents', 'playbook', 'pinned'];
      return ui.writeNote({ ...existing, slot, title: 'agents.md workspace playbook', tags, pinned: true, body }, existing);
    }
  }
  return { recoveryMenu, settings, lock, upgradeCircle, chatSyncMenu, docsMenu, playbook };
}
