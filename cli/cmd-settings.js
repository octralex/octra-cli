import { createInterface } from 'node:readline/promises';
import { AuthError, ProtocolError, ValidationError } from '../lib/errors.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import { abortGraduation, graduateLocalWorkspace } from '../lib/local-graduate.js';
import { isLocalWorkspaceId } from '../lib/local-store-format.js';
import { localStorePaths, recoverStaleLock } from '../lib/local-store-io.js';
import { activeSocketPath, assertNoConflictingSession, loadLocalConfig, lockSession, ownerSessionToken } from '../lib/session.js';
import { pingSession, saveWorkspaceConfig, waitSessionStopped } from '../lib/session.js';
import { getEffectiveSettings, loadSettings, resetSettings, setSetting, SETTING_KEYS, stateLockPath } from '../lib/settings.js';
import { invalid } from '../lib/ui-helpers.js';
import {
  assertRegistryCapacity,
  deleteLocalStoreSafely,
  deleteWorkspaceEntry,
  findWorkspace
} from '../lib/workspace-registry.js';
import { listWorkspaces, workspacePointerFromEntry } from '../lib/workspace-registry.js';
import * as cli from './parse.js';
export async function config({ pos, opts }) {
  const sub = (pos[1] || 'list').toLowerCase();
  const activeWs = () => {
    const cfg = loadLocalConfig();
    const id = cfg.workspace_mode === 'local' ? cfg.workspace_id : cfg.circle_id || cfg.workspace_id || '';
    return (id && findWorkspace(id)) || (cfg.network ? { network: cfg.network, active_agent: cfg.active_agent || '' } : {});
  };
  const cliCtx = () => ({ ttl: opts.ttl, network: cli.requestedNetwork(opts) });
  if (['ls', 'list', 'show'].includes(sub)) {
    cli.envNetwork();
    return { settings: loadSettings(), effective: getEffectiveSettings({ cli: cliCtx(), workspace: activeWs() }) };
  }
  if (sub === 'get') {
    cli.envNetwork();
    const key = cli.requireStringOpt(pos[2], 'setting key');
    if (!SETTING_KEYS.includes(key)) invalid(`unknown setting key: ${key}`);
    const effective = getEffectiveSettings({ cli: cliCtx(), workspace: activeWs() })[key];
    return { key, value: loadSettings()[key], effective };
  }
  if (sub === 'set') {
    const [key, raw] = [cli.requireStringOpt(pos[2], 'setting key'), pos.length > 3 ? pos.slice(3).join(' ') : opts.value];
    if (raw === undefined) invalid('usage: octra config set <key> <value>');
    const settings = setSetting(key, raw, { fromCli: true });
    return { ok: true, key, value: settings[key], settings };
  }
  if (sub === 'reset') return { ok: true, reset: pos[2] || 'all', settings: resetSettings(pos[2] || '') };
  invalid('usage: octra config <list|get|set|reset>');
}
async function promptExactName(name) {
  if (!process.stdin.isTTY)
    throw new AuthError('deleting a local store without --recovery requires an interactive terminal confirmation');
  console.error(`  WARNING: permanently deletes encrypted local store and primary Octra wallet for "${name}".`);
  console.error('  Unbacked keys and funds cannot be recovered.');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    if ((await rl.question(`  type "${name}" to permanently delete > `)).trim() !== name) throw new ValidationError('cancelled');
  } finally {
    rl.close();
  }
}
async function lockForeignDaemon(active, opts) {
  if (!process.stdin.isTTY && !opts['force-lock'])
    throw new AuthError('another workspace session is unlocked. pass --force-lock or run "octra lock" first');
  const sock = activeSocketPath();
  const getToken = async ping => {
    if (process.env.OCTRA_OWNER_TOKEN) return process.env.OCTRA_OWNER_TOKEN;
    const isLocal = ping.workspace_mode === 'local' || isLocalWorkspaceId(ping.workspace_id);
    const runningId = ping.workspace_id || ping.circle_id || active?.workspace_id || active?.circle_id || '';
    const runningEntry = findWorkspace(runningId);
    const base = { ...opts };
    for (const k of ['workspace', 'circle', 'devnet', 'mainnet', 'network', 'rpc', 'local']) delete base[k];
    const targetOpts = isLocal
      ? { ...base, workspace: ping.workspace_id, network: runningEntry?.network || '', rpc: ping.rpc_url }
      : { ...base, circle: ping.circle_id, rpc: ping.rpc_url };
    const client = await cli.getUnlockedClient(targetOpts, `password to lock ${runningEntry?.workspace_name || runningId}: `);
    return ownerSessionToken(client, ping);
  };
  await lockSession(sock, getToken);
  if (!(await waitSessionStopped(sock, 2000)))
    throw new AuthError('previous workspace session did not stop in time. run "octra lock" and retry');
}
export async function workspace({ pos, opts }) {
  const sub = (pos[1] || 'ls').toLowerCase();
  if (['ls', 'list'].includes(sub)) {
    const cfg = loadLocalConfig();
    const activeId = cfg.workspace_mode === 'local' ? cfg.workspace_id : cfg.circle_id || cfg.workspace_id || '';
    const all = listWorkspaces().map(({ vault_v2: _v, ...w }) => ({ ...w, active: w.workspace_id === activeId }));
    return { active_workspace_id: activeId || null, count: all.length, workspaces: all };
  }
  if (sub === 'use') {
    const entry = findWorkspace(cli.requireStringOpt(pos[2], 'workspace ID or name'));
    if (!entry) invalid(`workspace "${pos[2]}" not found`);
    if (entry.migrated_circle_id)
      invalid(
        `local workspace "${entry.workspace_name}" was graduated to Circle ${entry.migrated_circle_id}. run "octra workspace use ${entry.migrated_circle_id}"`
      );
    let active = null;
    try {
      active = await pingSession();
    } catch (err) {
      if (!(err instanceof ProtocolError)) throw err;
      await lockForeignDaemon({ workspace_id: '', circle_id: '' }, opts);
    }
    const activeId = active?.workspace_id || active?.circle_id || '';
    if (active && activeId && activeId !== entry.workspace_id) await lockForeignDaemon(active, opts);
    saveWorkspaceConfig(workspacePointerFromEntry(entry));
    const info = { workspace_mode: entry.workspace_mode, workspace_id: entry.workspace_id, workspace_name: entry.workspace_name };
    return { ok: true, ...info, network: entry.network };
  }
  if (sub === 'rm' || sub === 'remove') {
    const entry = findWorkspace(cli.requireStringOpt(pos[2], 'workspace ID or name'));
    if (!entry) invalid(`workspace "${pos[2]}" not found`);
    const cfg = loadLocalConfig();
    const curId = cfg.workspace_mode === 'local' ? cfg.workspace_id : cfg.circle_id || cfg.workspace_id || '';
    if (curId === entry.workspace_id) invalid('cannot remove the active workspace. switch to another workspace first');
    let live = null;
    try {
      live = await pingSession();
    } catch (err) {
      if (err instanceof ProtocolError) invalid('a legacy workspace daemon is running. run "octra lock" first');
      throw err;
    }
    if (live && (live.workspace_id || live.circle_id) === entry.workspace_id)
      invalid('workspace session is currently unlocked. run "octra lock" first');
    let deletedStore = false;
    if (opts['delete-local-store']) {
      if (entry.workspace_mode !== 'local') invalid('--delete-local-store applies only to local workspaces');
      if (opts.recovery) {
        const pw = await cli.resolvePassword(opts, `workspace password to verify recovery for ${entry.workspace_name}: `);
        const verifyFn = rec => LocalWorkspaceClient.verifyLocalRecovery({ record: rec, password: pw });
        await deleteLocalStoreSafely({ workspaceId: entry.workspace_id, recoveryPath: opts.recovery, verifyFn });
      } else {
        await promptExactName(entry.workspace_name);
        await deleteLocalStoreSafely({ workspaceId: entry.workspace_id, confirmed: true });
      }
      deletedStore = true;
    }
    deleteWorkspaceEntry(entry.workspace_id);
    return { ok: true, removed: entry.workspace_id, workspace_name: entry.workspace_name, deleted_local_store: deletedStore };
  }
  if (sub === 'restore-backup') {
    const query = cli.requireStringOpt(pos[2], 'local workspace ID or name');
    const entry = findWorkspace(query);
    if (entry?.migrated_circle_id)
      invalid(
        `local workspace "${entry.workspace_name}" was graduated to Circle ${entry.migrated_circle_id}. restore-backup is disabled for migrated workspaces`
      );
    const wid = entry?.workspace_mode === 'local' ? entry.workspace_id : isLocalWorkspaceId(query) ? query : '';
    if (!wid) invalid('restore-backup requires a local workspace ID (local:<32-hex>)');
    const password = await cli.resolvePassword(opts, 'local workspace password: ');
    const preview = await LocalWorkspaceClient.restoreBackup({ workspaceId: wid, password, confirmRestore: false });
    const fields = [
      ['workspace', wid],
      ['primary write_seq', String(preview.primary_write_seq)],
      ['backup write_seq', String(preview.backup_write_seq)]
    ];
    if (!opts.yes)
      await cli.confirm({ title: 'restore local workspace backup', action: 'overwrite primary store from backup', fields });
    return LocalWorkspaceClient.restoreBackup({
      workspaceId: wid,
      password,
      confirmRestore: true,
      expectedPrimarySeq: preview.primary_write_seq,
      expectedBackupSeq: preview.backup_write_seq
    });
  }
  if (sub === 'unlock-store') {
    const force = Boolean(opts.force);
    if (opts.state) return recoverStaleLock(stateLockPath(), { force });
    const query = cli.requireStringOpt(pos[2], 'local workspace ID or --state');
    const entry = findWorkspace(query);
    const wid = entry?.workspace_mode === 'local' ? entry.workspace_id : isLocalWorkspaceId(query) ? query : '';
    if (!wid) invalid('unlock-store requires a local workspace ID or --state');
    const paths = localStorePaths(wid);
    const store = await recoverStaleLock(paths.lockPath, { force });
    const grad = await recoverStaleLock(paths.gradLockPath, { force });
    return { ...store, removed: Boolean(store.removed || grad.removed), ...(grad.existed && { graduation_lock: grad }) };
  }
  invalid('usage: octra workspace <ls|use|rm|restore-backup|unlock-store>');
}
export async function restoreLocalJoin(recovery, opts) {
  assertRegistryCapacity({ reservedForId: recovery.workspace_id });
  await assertNoConflictingSession('', { action: 'restoring a local workspace' });
  const password = await cli.resolvePassword(opts, 'local workspace password: ');
  let r;
  try {
    r = await LocalWorkspaceClient.restoreLocalRecovery({ record: recovery, password, confirmOverwrite: false });
  } catch (err) {
    const d = err?.details;
    if (!d || d.existing_write_seq === undefined) throw err;
    const [curSeq, bakSeq] = [String(d.existing_write_seq), String(d.backup_write_seq)];
    const fields = [
      ['workspace', recovery.workspace_id],
      ['current write_seq', curSeq],
      ['backup write_seq', bakSeq]
    ];
    if (opts['overwrite-seq'] !== undefined) {
      const want = String(opts['overwrite-seq']).trim();
      if (want !== curSeq)
        invalid(`--overwrite-seq (${want}) does not match current write_seq (${curSeq}, backup write_seq ${bakSeq})`);
      r = await LocalWorkspaceClient.restoreLocalRecovery({
        record: recovery,
        password,
        confirmOverwrite: true,
        expectedExistingSeq: want
      });
    } else if (process.stdin.isTTY && !opts.json) {
      await cli.confirm({
        title: 'overwrite existing local workspace',
        action: 'replace local store with recovery snapshot',
        fields
      });
      r = await LocalWorkspaceClient.restoreLocalRecovery({
        record: recovery,
        password,
        confirmOverwrite: true,
        expectedExistingSeq: curSeq
      });
    } else {
      invalid(
        `local workspace ${recovery.workspace_id} already exists (current write_seq ${curSeq}, backup write_seq ${bakSeq}). pass --overwrite-seq ${curSeq} to confirm overwrite`
      );
    }
  }
  const meta = { workspace_mode: 'local', workspace_id: r.workspace_id, workspace_name: r.workspace_name };
  const netMeta = { network: r.network, rpc_url: r.client.rpcUrl, handle: r.handle, owner: r.owner };
  saveWorkspaceConfig({ ...meta, ...netMeta, cloud_name: r.workspace_name, migrated_circle_id: '', setup_complete: true });
  const ov = r.overwritten
    ? { overwritten: true, previous_write_seq: r.previous_write_seq, backup_write_seq: r.backup_write_seq }
    : {};
  return { client: r.client, joined: { restored: true, ...meta, ...ov, owner: r.owner, network: r.network, counts: r.counts } };
}
export async function upgradeToCircle({ opts }) {
  const target = cli.resolveWorkspace(opts);
  if (target.workspaceMode !== 'local' || !isLocalWorkspaceId(target.workspaceId))
    invalid('backup requires an active or --workspace local workspace');
  if (opts.abort) return abortGraduation({ workspaceId: target.workspaceId });
  const localClient = await cli.getUnlockedClient(opts, 'local workspace password: ', target);
  const onConfirm = opts.yes
    ? null
    : async ({ preflight, pricing, address, network, rpcUrl, privacyClass }) => {
        const txs = `${preflight.setup_txs} setup, ${preflight.copy_txs} copy`;
        const fee = `${pricing.required_oct} OCT (balance ${pricing.balance_oct} OCT)`;
        const fields = [
          ['network', network],
          ['rpc', rpcUrl],
          ['privacy', privacyClass],
          ['wallet', address],
          ['transactions', txs],
          ['estimated fee', fee]
        ];
        await cli.confirm({
          title: 'back up local workspace to encrypted octra circle',
          action: 'deploy and copy to encrypted circle',
          fields
        });
      };
  const [explicitNet, explicitRpc] = [cli.requestedNetwork(opts) || cli.envNetwork(), cli.requestRpc(opts)];
  const savedRpc = !explicitRpc && target.net.custom_rpc && (!explicitNet || explicitNet === target.network) ? target.rpcUrl : '';
  const netOpts = { network: explicitNet || '', rpcUrl: explicitRpc || savedRpc, privacyClass: opts.privacy || '' };
  const flags = {
    includeOwnerWrap: opts['with-member-key'] !== undefined ? Boolean(opts['with-member-key']) : undefined,
    localVault: opts['local-vault'] !== undefined ? Boolean(opts['local-vault']) : undefined,
    wasmPath: opts.wasm || undefined
  };
  return graduateLocalWorkspace({ localClient, ...netOpts, ...flags, recoveryOut: opts['recovery-out'] || '', onConfirm });
}
