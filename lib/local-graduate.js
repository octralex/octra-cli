import crypto from 'node:crypto';
import path from 'node:path';
import { signerWallet } from './client-base.js';
import { AgentCloudClient } from './client.js';
import { CIRCLE_RE, ensure } from './crypto-kdf.js';
import { errorMessage, ProtocolError, RpcError, ValidationError } from './errors.js';
import { defaultStateDir, readWasmBytes, removeIfExists } from './fs-safe.js';
import { copyWorkspaceToCircle, computeWorkspaceLogicalDigest } from './local-graduate-copy.js';
import { readCircleWorkspaceSnapshot, snapshotLocalWorkspace } from './local-graduate-copy.js';
import { checkActiveDaemon, computeGraduationFees, lockMatchingLocalDaemon } from './local-graduate-journal.js';
import {
  checkInflightTx,
  createConfirmJournal,
  finalizeGraduationArchive,
  hasAnyBroadcastTx,
  loadGraduationJournal,
  rollbackFailedDeploy
} from './local-graduate-journal.js';
import {
  commitGraduatedConfigAt,
  normalizeContextBlobs,
  readConfigAt,
  recoverConfirmedBlob,
  saveGraduationJournal
} from './local-graduate-journal.js';
import { withFileLock } from './local-store-io.js';
import { resolveNetwork } from './networks.js';
import { buildRecoveryRecord, readRecoveryFile, verifyRecoveryRestore, writeRecoveryFile } from './recovery.js';
import { resolvePrivacyForNetwork, Rpc, Signer } from './rpc.js';
import { assertWritableStateDir } from './session.js';
import { reconcileSetupState } from './setup-state.js';
import { DEFAULT_WASM } from './ui-helpers.js';
import { assertRegistryCapacity, releaseRegistrySlot, reserveRegistrySlot, upsertWorkspace } from './workspace-registry.js';
export {
  abortGraduation,
  finalizeGraduationArchive,
  GRAD_SCHEMA,
  hasAnyBroadcastTx,
  loadGraduationJournal,
  reconcilePendingGraduationCutover
} from './local-graduate-journal.js';
export async function graduateLocalWorkspace(opts) {
  const { localClient, network = '', rpcUrl = '', privacyClass = '' } = opts;
  const { wasmPath = DEFAULT_WASM, recoveryOut = '', onProgress = null, onConfirm = null } = opts;
  const stateDir = opts.stateDir || localClient?.stateDir || defaultStateDir();
  const password = opts.password || localClient?.password || '';
  ensure(localClient?.workspaceMode === 'local', 'backup requires an unlocked local workspace');
  ensure(typeof password === 'string' && password.length >= 12, 'workspace password required for graduation');
  assertWritableStateDir(stateDir);
  const wid = localClient.workspaceId;
  const lockOpts = { recoveryHint: `octra workspace unlock-store ${wid}` };
  const gradLockOpts = { timeoutMs: 0, recoveryHint: lockOpts.recoveryHint };
  const withGradLock = fn => withFileLock(localClient.paths.gradLockPath, fn, gradLockOpts);
  let [grad, snapshot, createdConfirmJournal] = [loadGraduationJournal(wid, stateDir), null, false];
  const cleanupConfirmJournal = async () => {
    if (!createdConfirmJournal || hasAnyBroadcastTx(grad)) return;
    let removed = false;
    await withFileLock(
      localClient.paths.lockPath,
      () => {
        if (loadGraduationJournal(wid, stateDir)?.run_id === grad.run_id) {
          removeIfExists(localClient.paths.gradPath);
          removed = true;
        }
      },
      lockOpts
    );
    if (removed) releaseRegistrySlot(wid, { stateDir });
    createdConfirmJournal = false;
  };
  const computeFees = (rpc, addr, snap, curGrad, incWrap, locVault, isConfirm) =>
    computeGraduationFees({ rpc, wasmPath, addr, snap, curGrad, incWrap, locVault, isConfirm });
  if (!grad && typeof onConfirm === 'function') {
    assertRegistryCapacity({ stateDir });
    const storedNet = localClient.network === 'mainnet' || localClient.network === 'devnet' ? localClient.network : '';
    const targetNet = network || storedNet;
    ensure(targetNet === 'mainnet' || targetNet === 'devnet', 'select --mainnet or --devnet explicitly for graduation');
    const net = resolveNetwork({ network: targetNet, rpcUrl });
    const targetRpc = rpcUrl || net.rpc_url;
    const priv = resolvePrivacyForNetwork(privacyClass || '', net.id, { explicit: Boolean(privacyClass) });
    const [includeOwnerWrap, localVault, startedAtMs] = [Boolean(opts.includeOwnerWrap), Boolean(opts.localVault), Date.now()];
    await withGradLock(() =>
      withFileLock(
        localClient.paths.lockPath,
        async () => {
          ensure(!loadGraduationJournal(wid, stateDir), 'graduation is already in progress');
          localClient._reloadFromDisk();
          assertRegistryCapacity({ stateDir, migrate: false });
          snapshot = await snapshotLocalWorkspace(localClient, { startedAtMs });
          grad = createConfirmJournal(wid, stateDir, {
            runId: crypto.randomUUID(),
            network: net.id,
            rpcUrl: targetRpc,
            privacyClass: priv,
            includeOwnerWrap,
            localVault,
            writeSeq: snapshot.write_seq,
            startedAtMs
          });
          createdConfirmJournal = true;
        },
        lockOpts
      )
    );
    try {
      const [rpc, addr] = [opts.rpc || new Rpc(targetRpc, net.id), localClient.signer.address];
      const { preflight, pricing } = await computeFees(rpc, addr, snapshot, grad, includeOwnerWrap, localVault, true);
      await onConfirm({ preflight, pricing, address: addr, network: net.id, rpcUrl: targetRpc, privacyClass: priv });
    } catch (err) {
      await cleanupConfirmJournal();
      throw err;
    }
  }
  try {
    return await withGradLock(async () => {
      const diskGrad = loadGraduationJournal(wid, stateDir);
      if (createdConfirmJournal) {
        ensure(
          diskGrad?.run_id === grad.run_id && diskGrad.stage === 'confirm',
          'graduation was aborted or replaced during confirmation'
        );
        reserveRegistrySlot(wid, { stateDir, reservedForId: grad?.circle_id || '' });
        try {
          await withFileLock(
            localClient.paths.lockPath,
            () => {
              const cur = loadGraduationJournal(wid, stateDir);
              ensure(
                cur?.run_id === grad.run_id && cur.stage === 'confirm',
                'graduation was aborted or replaced during confirmation'
              );
              localClient._reloadFromDisk();
              ensure(
                localClient._envelope.write_seq === snapshot.write_seq,
                'local store changed during graduation',
                ProtocolError
              );
              assertRegistryCapacity({ stateDir, reservedForId: cur.circle_id || '', reservationId: wid, migrate: false });
              grad = saveGraduationJournal(wid, stateDir, { ...cur, stage: 'deploy' });
              createdConfirmJournal = false;
            },
            lockOpts
          );
        } catch (err) {
          releaseRegistrySlot(wid, { stateDir });
          throw err;
        }
      } else grad = diskGrad;
      if (grad?.stage === 'confirm')
        throw new ValidationError('another graduation is already in progress. finish or run "octra backup --abort"');
      if (grad?.stage === 'cutover' && CIRCLE_RE.test(grad.circle_id || '')) {
        const cfg = readConfigAt(stateDir);
        if (grad.cutover_committed || (cfg.workspace_mode === 'circle' && cfg.circle_id === grad.circle_id))
          return {
            ok: true,
            resumed_cutover: true,
            ...(await finalizeGraduationArchive({ workspaceId: wid, circleId: grad.circle_id, stateDir }))
          };
      }
      const includeOwnerWrap = grad ? Boolean(grad.include_owner_wrap) : Boolean(opts.includeOwnerWrap);
      const localVault = grad ? Boolean(grad.local_vault) : Boolean(opts.localVault);
      if (grad) {
        if (typeof opts.localVault === 'boolean' && opts.localVault !== Boolean(grad.local_vault))
          throw new ValidationError(
            `graduation resume option mismatch: original graduation ${grad.local_vault ? 'used' : 'did not use'} --local-vault`
          );
        if (typeof opts.includeOwnerWrap === 'boolean' && opts.includeOwnerWrap !== Boolean(grad.include_owner_wrap))
          throw new ValidationError(
            `graduation resume option mismatch: original graduation ${grad.include_owner_wrap ? 'used' : 'did not use'} --with-member-key`
          );
      }
      await checkActiveDaemon(localClient);
      const storedNet = localClient.network === 'mainnet' || localClient.network === 'devnet' ? localClient.network : '';
      const targetNet = network || grad?.network || storedNet;
      ensure(targetNet === 'mainnet' || targetNet === 'devnet', 'select --mainnet or --devnet explicitly for graduation');
      if (grad && network) ensure(network === grad.network, `graduation resume network mismatch (started on ${grad.network})`);
      const net = resolveNetwork({ network: targetNet, rpcUrl: rpcUrl || grad?.rpc_url || '' });
      const targetRpc = rpcUrl || grad?.rpc_url || net.rpc_url;
      const priv = resolvePrivacyForNetwork(privacyClass || grad?.privacy_class || '', net.id, {
        explicit: Boolean(privacyClass)
      });
      if (grad && privacyClass)
        ensure(priv === grad.privacy_class, `graduation resume privacy mismatch (started with ${grad.privacy_class})`);
      const startedAtMs = grad?.started_at_ms || Date.now();
      const freshDeploy = !grad;
      if (!grad) {
        assertRegistryCapacity({ stateDir });
        await withFileLock(
          localClient.paths.lockPath,
          async () => {
            ensure(!loadGraduationJournal(wid, stateDir), 'graduation is already in progress');
            localClient._reloadFromDisk();
            assertRegistryCapacity({ stateDir, migrate: false });
            snapshot = await snapshotLocalWorkspace(localClient, { startedAtMs });
            grad = createConfirmJournal(wid, stateDir, {
              runId: crypto.randomUUID(),
              network: net.id,
              rpcUrl: targetRpc,
              privacyClass: priv,
              includeOwnerWrap,
              localVault,
              writeSeq: snapshot.write_seq,
              startedAtMs
            });
            createdConfirmJournal = true;
          },
          lockOpts
        );
      } else {
        localClient._reloadFromDisk();
        ensure(
          grad.source_write_seq === localClient._envelope.write_seq,
          'local store write_seq changed during graduation',
          ProtocolError
        );
        if (hasAnyBroadcastTx(grad))
          ensure(grad.network === net.id && grad.rpc_url === targetRpc, 'graduation resume target network/RPC mismatch');
        else if (grad.network !== net.id || grad.rpc_url !== targetRpc)
          grad = saveGraduationJournal(wid, stateDir, { ...grad, network: net.id, rpc_url: targetRpc, privacy_class: priv });
        reserveRegistrySlot(wid, { stateDir, reservedForId: grad.circle_id || '' });
        if (!snapshot) snapshot = await snapshotLocalWorkspace(localClient, { startedAtMs });
      }
      const [rpc, addr] = [opts.rpc || new Rpc(targetRpc, net.id), localClient.signer.address];
      const activeSigner = new Signer(rpc, signerWallet(localClient.signer));
      if (!freshDeploy && hasAnyBroadcastTx(grad)) {
        const rec = await reconcileSetupState({ rpc, signer: activeSigner, state: grad });
        grad = saveGraduationJournal(wid, stateDir, {
          ...grad,
          steps: rec.state.steps,
          circle_id: rec.state.circle_id || grad.circle_id
        });
        const pendingErr = (msg, tx_hash) => Object.assign(new RpcError(msg), { tx_hash, state: 'unknown' });
        if (rec.action === 'wait_receipt')
          throw pendingErr(rec.summary + ' wait for confirmation before resuming.', rec.pending_tx);
        const inflightCheck = await checkInflightTx(rpc, grad.inflight);
        if (inflightCheck.status === 'pending')
          throw pendingErr(
            `previous graduation transaction ${grad.inflight.tx_hash} has not settled yet. retry later.`,
            grad.inflight.tx_hash
          );
        if (grad.inflight) {
          const context_blobs = recoverConfirmedBlob(grad.context_blobs, grad.inflight, inflightCheck.receipt);
          grad = saveGraduationJournal(wid, stateDir, { ...grad, inflight: null, context_blobs });
        }
      }
      const { setupDone } = await computeFees(rpc, addr, snapshot, grad, includeOwnerWrap, localVault, createdConfirmJournal);
      if (createdConfirmJournal) {
        reserveRegistrySlot(wid, { stateDir, reservedForId: grad?.circle_id || '' });
        grad = saveGraduationJournal(wid, stateDir, { ...grad, stage: 'deploy' });
        createdConfirmJournal = false;
      }
      if (!grad.run_id) grad = saveGraduationJournal(wid, stateDir, { ...grad, run_id: crypto.randomUUID() });
      const activeRunId = grad.run_id;
      let activeContext = null;
      const onBeforeBroadcast = info => {
        const cur = loadGraduationJournal(wid, stateDir);
        ensure(cur && cur.run_id === activeRunId, 'graduation journal ownership lost before broadcast', ProtocolError);
        localClient._reloadFromDisk();
        ensure(localClient._envelope.write_seq === snapshot.write_seq, 'local store changed before broadcast', ProtocolError);
        const [steps, circle_id] = [{ ...grad.steps }, info.circle_id || grad.circle_id || ''];
        if (info.step && steps[info.step]) {
          const extra = info.step === 'deploy' && circle_id ? { circle_id } : {};
          steps[info.step] = { ...steps[info.step], status: 'submitted', tx_hash: info.tx_hash, nonce: info.nonce, ...extra };
        }
        const blobCtx = info.method === 'put_blob' && activeContext ? { context_blob: activeContext } : {};
        const txInfo = { tx_hash: info.tx_hash, nonce: info.nonce, op_type: info.op_type, to: info.to, circle_id, ...blobCtx };
        const inflight = info.step ? grad.inflight : txInfo;
        const count = Number(grad.broadcast_count || 0) + 1;
        grad = saveGraduationJournal(wid, stateDir, { ...grad, circle_id, steps, inflight, broadcast_count: count });
      };
      const onStep = ({ step, status, tx_hash, circle_id }) => {
        const [steps, prev] = [{ ...grad.steps }, grad.steps[step] || {}];
        if (status === 'starting' && ['submitted', 'confirmed'].includes(prev.status)) return;
        steps[step] = { ...prev, status, ...(tx_hash && { tx_hash }), ...(step === 'deploy' && circle_id && { circle_id }) };
        grad = saveGraduationJournal(wid, stateDir, { ...grad, circle_id: circle_id || grad.circle_id, steps });
        onProgress?.(`${step} ${status}`);
      };
      let circleClient, vaultV2;
      if (setupDone) {
        const unlockFn = opts.unlockCircleFn || (a => AgentCloudClient.unlock(a));
        const uA = { rpcUrl: targetRpc, network: net.id, circleId: grad.circle_id, wallet: signerWallet(localClient.signer) };
        circleClient = await unlockFn({ ...uA, password, handle: snapshot.meta.handle });
        vaultV2 = localClient._envelope.vault_v2;
      } else {
        const deployFn = opts.deployFn || (a => AgentCloudClient.deployNew(a));
        const wasmBytes = opts.wasmBytes || readWasmBytes(wasmPath);
        const dA = { rpcUrl: targetRpc, network: net.id, wallet: signerWallet(localClient.signer), wasmBytes };
        const dB = { password, privacyClass: priv, handle: snapshot.meta.handle, name: snapshot.meta.name };
        const dC = {
          ownerLabel: snapshot.profile?.label || snapshot.meta.handle,
          ownerProfile: snapshot.profile,
          includeOwnerWrap,
          localVault
        };
        const hadConfirmed = Object.values(grad.steps || {}).some(s => s?.status === 'confirmed');
        const prevBroadcastCount = Number(grad.broadcast_count || 0);
        let dep;
        try {
          dep = await deployFn({
            ...dA,
            ...dB,
            ...dC,
            description: snapshot.meta.description || '',
            resumeState: grad,
            onStep,
            onBeforeBroadcast
          });
        } catch (depErr) {
          grad = rollbackFailedDeploy(wid, stateDir, grad, { hadConfirmed, prevBroadcastCount, depErr });
          throw depErr;
        }
        [circleClient, vaultV2] = [dep.client, dep.vault_v2];
        grad = saveGraduationJournal(wid, stateDir, { ...grad, circle_id: dep.circle_id, stage: 'copy' });
      }
      const circleId = circleClient.circleId;
      if (circleClient.signer) circleClient.signer.onBeforeBroadcast = onBeforeBroadcast;
      const onWriteConfirmed = () => grad.inflight && (grad = saveGraduationJournal(wid, stateDir, { ...grad, inflight: null }));
      const onContextBlobConfirmed = (slot, { sha256, blobIds }) => {
        const rest = normalizeContextBlobs(grad.context_blobs).filter(e => e.slot !== slot);
        grad = saveGraduationJournal(wid, stateDir, {
          ...grad,
          inflight: null,
          context_blobs: [...rest, { slot, sha256, blob_ids: blobIds }]
        });
      };
      const onContextDone = slot => {
        activeContext = null;
        const list = normalizeContextBlobs(grad.context_blobs);
        if (!list.some(e => e.slot === slot)) return;
        grad = saveGraduationJournal(wid, stateDir, { ...grad, context_blobs: list.filter(e => e.slot !== slot) });
      };
      let copyRes, dstDigest, recPath, verified;
      try {
        copyRes = await copyWorkspaceToCircle({
          snapshot,
          circleClient,
          privacyClass: priv,
          onProgress,
          onWriteConfirmed,
          contextBlobs: normalizeContextBlobs(grad.context_blobs),
          onContextStart: info => (activeContext = info),
          onContextBlobConfirmed,
          onContextDone
        });
        if (circleClient.signer) circleClient.signer.onBeforeBroadcast = null;
        await (opts.lockDaemonFn || lockMatchingLocalDaemon)(localClient);
        const srcDigest = computeWorkspaceLogicalDigest(snapshot, { circleId, sourceWorkspaceId: wid, privacyClass: priv });
        const dstSnap = await readCircleWorkspaceSnapshot(circleClient, snapshot.handoffs.length);
        dstDigest = computeWorkspaceLogicalDigest(dstSnap, { circleId, sourceWorkspaceId: wid, privacyClass: priv });
        const sameCounts = ['contexts', 'handoffs', 'secrets'].every(k => dstDigest.counts[k] === srcDigest.counts[k]);
        ensure(
          dstDigest.digest === srcDigest.digest && sameCounts,
          'graduated circle logical-content digest mismatch before cutover',
          ProtocolError
        );
        const rA = { network: net.id, rpcUrl: targetRpc, circleId, handle: snapshot.meta.handle, owner: addr };
        const recObj = buildRecoveryRecord({ ...rA, cloudName: snapshot.meta.name, vaultV2, privacyClass: priv, localVault });
        recPath = writeRecoveryFile(recoveryOut || path.join(stateDir, `recovery-${net.id}-${circleId}.octra.json`), recObj);
        onProgress?.('verifying encrypted circle recovery');
        const vOpts = { recovery: readRecoveryFile(recPath), password, rpcUrl: targetRpc, ownerAddress: addr };
        verified = await (opts.verifyRecoveryFn || verifyRecoveryRestore)(vOpts);
        ensure(
          verified?.ok !== false && verified?.circle_id === circleId,
          'circle recovery verification failed before cutover',
          ProtocolError
        );
      } finally {
        verified?.client?.wipeKeys?.();
        circleClient?.wipeKeys?.();
      }
      const eA = { workspace_mode: 'circle', workspace_id: circleId, circle_id: circleId, root_circle_id: circleId };
      const eB = { workspace_name: snapshot.meta.name, handle: snapshot.meta.handle, owner: addr, signer_address: addr };
      const entry = { ...eA, ...eB, network: net.id, rpc_url: targetRpc, privacy_class: priv, vault_v2: vaultV2 };
      upsertWorkspace(entry, { stateDir, consumeReservation: wid });
      grad = saveGraduationJournal(wid, stateDir, { ...grad, circle_id: circleId, stage: 'cutover' });
      commitGraduatedConfigAt(stateDir, entry, snapshot.meta.name);
      grad = saveGraduationJournal(wid, stateDir, { ...grad, cutover_committed: true });
      try {
        await localClient.stampMigratedCircle(circleId);
      } catch (err) {
        onProgress?.('local archive stamp skipped: ' + errorMessage(err));
      }
      const done = await finalizeGraduationArchive({ workspaceId: wid, circleId, stateDir });
      const outA = { ok: true, workspace_id: wid, circle_id: circleId, network: net.id, rpc_url: targetRpc, privacy_class: priv };
      return {
        ...outA,
        digest: dstDigest.digest,
        counts: dstDigest.counts,
        copied: copyRes.stats,
        recovery_file: recPath,
        migrated_store: done.migrated_store
      };
    });
  } catch (err) {
    await cleanupConfirmJournal();
    throw err;
  }
}
