import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installFastOfflineScrypt } from './mock-scrypt.js';
installFastOfflineScrypt();
import { CIRCLE_RE, useAndWipeAsync } from '../lib/crypto-kdf.js';
import { AuthError, CryptoError, IoError, ProtocolError, ValidationError } from '../lib/errors.js';
import { readBufferNoFollow, writeDurable } from '../lib/fs-safe.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import {
  deriveLocalSecretKey,
  generateLocalWorkspaceId,
  isLocalWorkspaceId,
  localKdfScope,
  openStoreEnvelope,
  parseLocalRecoveryRecord,
  parseOuterEnvelope,
  validateHandle,
  validateWorkspaceName
} from '../lib/local-store-format.js';
import { localStorePaths, recoverStaleLock, withFileLock } from '../lib/local-store-io.js';
import { defaultRecoveryPath, readRecoveryFile, verifyRecoveryRestore, writeRecoveryFile } from '../lib/recovery.js';

function tmpDir(t, prefix = 'octra-m1-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('M1: writeDurable, readBufferNoFollow symlink/size guards, and useAndWipeAsync', async t => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'a.json');
  writeDurable(f, '{"ok":true}\n', 0o600);
  const read = readBufferNoFollow(f, { maxBytes: 1024 });
  assert.equal(read.bytes.toString('utf8'), '{"ok":true}\n');
  assert.throws(() => readBufferNoFollow(f, { maxBytes: 4 }), IoError);

  const link = path.join(dir, 'link.json');
  fs.symlinkSync(f, link);
  assert.throws(() => readBufferNoFollow(link), IoError);

  const secret = Buffer.from('top-secret-buffer');
  const out = await useAndWipeAsync(secret, async b => {
    await Promise.resolve();
    return b.length;
  });
  assert.equal(out, 17);
  assert.equal(
    secret.every(x => x === 0),
    true
  );
});

test('M1: pure local-store-format validation, dual salts, strict UTF-8, and AAD checks', () => {
  const id = generateLocalWorkspaceId();
  assert.equal(isLocalWorkspaceId(id), true);
  assert.equal(CIRCLE_RE.test(id), false);
  assert.equal(localKdfScope(id), 'local-' + id.slice(6));
  assert.equal(localKdfScope(id).includes(':'), false);

  assert.equal(validateWorkspaceName('  My Workspace 1  '), 'My Workspace 1');
  assert.throws(() => validateWorkspaceName('bad\x07name'), ValidationError);
  assert.throws(() => validateWorkspaceName('x'.repeat(65)), ValidationError);
  assert.equal(validateHandle('alex_dev-1'), 'alex_dev-1');
  assert.throws(() => validateHandle('a'), ValidationError);
  assert.throws(() => validateHandle('bad handle'), ValidationError);

  const seed = crypto.randomBytes(32);
  const salt = crypto.randomBytes(16).toString('hex');
  const kOwner = deriveLocalSecretKey(seed, salt, id, 1, 'owner-value');
  const kAgent = deriveLocalSecretKey(seed, salt, id, 1, 'agent-value');
  assert.notDeepEqual(kOwner, kAgent);
  assert.throws(() => deriveLocalSecretKey(seed, 'short', id, 1, 'owner-value'), CryptoError);
  assert.throws(() => parseOuterEnvelope(Buffer.from([0x7b, 0xff, 0x7d])), CryptoError);
});

test('M1: linkSync locking fails closed on contention and recoverStaleLock validates live PID and foreign host', async t => {
  const dir = tmpDir(t);
  const lockPath = path.join(dir, 'store.lock');
  await withFileLock(lockPath, async () => {
    assert.equal(fs.existsSync(lockPath), true);
    await assert.rejects(
      withFileLock(lockPath, async () => 'never', {
        timeoutMs: 60,
        pollMs: 15,
        recoveryHint: 'octra workspace unlock-store local:abc'
      }),
      err => err instanceof IoError && /octra workspace unlock-store/.test(err.message)
    );
  });
  assert.equal(fs.existsSync(lockPath), false);

  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, host: os.hostname(), started_at: '2027-01-01T00:00:00Z', nonce: 'live' })
  );
  await assert.rejects(
    withFileLock(lockPath, async () => 'never', {
      timeoutMs: 60,
      pollMs: 15,
      recoveryHint: 'octra workspace unlock-store local:abc'
    }),
    err => err instanceof IoError && /octra workspace unlock-store/.test(err.message)
  );
  await assert.rejects(recoverStaleLock(lockPath), err => err instanceof IoError && /live process/i.test(err.message));
  fs.unlinkSync(lockPath);

  const deadPid = 9999999;
  const staleTemp = path.join(dir, `store.lock.${deadPid}.abc123.tmp`);
  fs.writeFileSync(staleTemp, 'temp');
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: deadPid, host: 'other-host.invalid', started_at: '2027-01-01T00:00:00Z', nonce: 'n1' })
  );
  await assert.rejects(recoverStaleLock(lockPath), err => err instanceof IoError && /another host/i.test(err.message));
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: deadPid, host: os.hostname(), started_at: '2027-01-01T00:00:00Z', nonce: 'n2' })
  );
  const rec = await recoverStaleLock(lockPath);
  assert.equal(rec.removed, true);
  assert.equal(rec.cleaned_temps, 1);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(staleTemp), false);
});

test('M1: LocalWorkspaceClient full zero-network lifecycle, CAS, roles, passwd .bak-first, rollback guard, backup & recovery', async t => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('unexpected outbound network call in zero-network local mode');
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const stateDir = tmpDir(t, 'octra-local-state-');
  const pw1 = 'correct-horse-battery-1';
  const pw2 = 'rotated-horse-battery-2';
  const created = await LocalWorkspaceClient.create({
    workspaceName: 'Local Lab',
    handle: 'alex',
    password: pw1,
    network: 'devnet',
    stateDir
  });
  const { client, workspace_id: wid } = created;
  assert.equal(isLocalWorkspaceId(wid), true);
  assert.equal(client.circleId, null);

  const st = await client.getStatus();
  assert.equal(st.workspace_mode, 'local');
  assert.equal(st.workspace_id, wid);
  assert.equal(st.circle_id, null);
  assert.equal(st.privacy_class, 'local');
  assert.equal(st.encrypted_status, 'local_offline');

  const rawOnDisk = fs.readFileSync(client.storePath, 'utf8');
  assert.equal(rawOnDisk.includes('Local Lab'), false);
  assert.equal(rawOnDisk.includes(pw1), false);

  for (const fn of [
    'addMember',
    'upgradeProgram',
    'rollover',
    'setReadOnly',
    'recoverLegacySecret',
    'circleInfo',
    'circleView'
  ]) {
    assert.throws(
      () => client[fn](),
      err => err instanceof ValidationError && /octra backup|upgrade-to-circle/.test(err.message)
    );
  }

  const c1 = await client.putContext({
    slot: 'projects/app',
    title: 'App',
    body: 'hello local',
    tags: ['local-only'],
    expectedRev: 0
  });
  assert.equal(c1.rev, 1);
  await assert.rejects(
    client.putContext({ slot: 'projects/app', body: 'conflict', expectedRev: 0 }),
    err => err instanceof ProtocolError && err.current_rev === 1
  );
  const c2 = await client.putContext({
    slot: 'projects/app',
    title: 'App v2',
    body: 'updated local',
    tags: ['local-only'],
    expectedRev: 1,
    pin: true
  });
  assert.equal(c2.rev, 2);
  assert.equal((await client.getContext('projects/app')).body, 'updated local');
  assert.equal((await client.listContexts()).total, 1);

  const h1 = await client.createHandoff({
    toAgent: 'codex',
    title: 'Ship M1',
    summary: 'local handoff',
    ctxSlot: 'projects/app',
    priority: 'high'
  });
  assert.equal(h1.hid, 1);
  assert.equal(h1.ctx_cid, c1.cid);
  const claimed = await client.claimHandoff(1, { lease: 120, agent: 'codex', note: 'starting' });
  assert.ok(claimed.lease_until_ms > Date.now());
  await assert.rejects(client.claimHandoff(1, { agent: 'claude' }), ProtocolError);
  await client.addHandoffNote(1, { agent: 'codex', body: 'checkpoint 1' });
  await assert.rejects(client.addHandoffNote(1, { agent: 'codex', body: 'x'.repeat(7000) }), ValidationError);
  await client.updateHandoffStatus(1, 'done', { agent: 'codex', summary: 'finished' });
  const hFull = await client.getHandoff(1, true);
  assert.equal(hFull.status, 'done');
  assert.equal(hFull.timeline.length, 2);
  assert.equal(hFull.result.summary, 'finished');

  await client.putSecret({ name: 'ops/key', policy: 'owner-only', value: 'sk-owner-123', expectedRev: 0 });
  await client.putSecret({ name: 'ops/shared', policy: 'agent-readable', value: 'pub-agent-456', expectedRev: 0 });
  await client.putSecret({ name: 'env/dev', kind: 'env', policy: 'env-only', env: { API_KEY: 'env-789' }, expectedRev: 0 });
  await assert.rejects(client.putSecret({ name: 'ops/key', kind: 'env', value: 'x' }), ProtocolError);
  await assert.rejects(client.getSecret('ops/key', { callerRole: 'agent' }), AuthError);
  await assert.rejects(client.getSecret('env/dev', { callerRole: 'agent' }), AuthError);
  assert.equal((await client.getSecret('env/dev', { callerRole: 'env' })).env.API_KEY, 'env-789');
  assert.equal((await client.getSecret('ops/shared', { callerRole: 'agent' })).value, 'pub-agent-456');

  const wEvm = await client.createWallet({ name: 'evm/dev', chain: 'base' });
  assert.equal(wEvm.kind, 'wallet');
  assert.equal(wEvm.policy, 'owner-only');
  assert.equal((await client.listWallets()).wallets.length, 1);
  await assert.rejects(client.getSecret('evm/dev', { callerRole: 'agent' }), AuthError);

  const hist = [];
  for await (const part of client.workspaceHistory()) hist.push(part);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].circle, wid);
  assert.equal((await client.circleCapacity()).needs_rollover, false);

  const origSlotKey = Buffer.from(client.slotKey);
  const origVaultSalt = client.vaultSalt;
  const origKdfSalt = client.kdfSalt;
  const rot = await client.rotateKeyEpoch({ password: pw1 });
  assert.equal(rot.key_epoch, 2);
  assert.deepEqual(client.slotKey, origSlotKey);
  assert.equal((await client.getSecret('ops/key')).value, 'sk-owner-123');

  const paths = localStorePaths(wid, stateDir);
  const changed = await client.changePassword(pw2, { password: pw1 });
  assert.equal(changed.key_epoch, 3);
  assert.deepEqual(client.slotKey, origSlotKey);
  assert.equal(client.vaultSalt, origVaultSalt);
  assert.notEqual(client.kdfSalt, origKdfSalt);
  assert.equal(fs.readFileSync(paths.storePath).equals(fs.readFileSync(paths.bakPath)), true);
  await assert.rejects(LocalWorkspaceClient.unlock({ workspaceId: wid, password: pw1, stateDir }), AuthError);

  const unlocked = await LocalWorkspaceClient.unlock({ workspaceId: wid, password: pw2, stateDir });
  assert.equal(unlocked.keyEpoch, 3);
  assert.equal((await unlocked.getSecret('ops/key')).value, 'sk-owner-123');

  const sessState = unlocked.exportSessionState();
  assert.equal(sessState.password, undefined);
  assert.equal(sessState.workspace_mode, 'local');
  const fromSess = LocalWorkspaceClient.fromSessionState(sessState);
  assert.equal((await fromSess.getContext('projects/app')).body, 'updated local');

  const rec = await unlocked.exportLocalRecovery();
  assert.equal(parseLocalRecoveryRecord(rec).schema, 'octra-local-recovery');
  const recPath = path.join(stateDir, path.basename(defaultRecoveryPath('devnet', wid)));
  writeRecoveryFile(recPath, rec);
  const verified = await verifyRecoveryRestore({ record: readRecoveryFile(recPath), password: pw2 });
  assert.equal(verified.ok, true);
  assert.equal(verified.workspace_mode, 'local');
  assert.equal(verified.counts.contexts, 1);
  assert.equal(verified.counts.handoffs, 1);
  assert.equal(verified.counts.secrets, 4);

  const cleanStateDir = tmpDir(t, 'octra-local-restore-');
  const restored = await LocalWorkspaceClient.restoreLocalRecovery({
    record: readRecoveryFile(recPath),
    password: pw2,
    stateDir: cleanStateDir
  });
  assert.equal(restored.client.signer.address, client.signer.address);
  assert.equal((await restored.client.getSecret('ops/key')).value, 'sk-owner-123');
  await assert.rejects(
    LocalWorkspaceClient.restoreLocalRecovery({ record: readRecoveryFile(recPath), password: pw2, stateDir: cleanStateDir }),
    err => err instanceof ValidationError && err.details?.existing_write_seq === err.details?.backup_write_seq
  );

  const envNow = parseOuterEnvelope(fs.readFileSync(paths.storePath));
  assert.throws(() => openStoreEnvelope({ ...envNow, write_seq: envNow.write_seq + 1 }, unlocked._activeKey()), CryptoError);

  fs.writeFileSync(paths.gradPath, '{"active":true}');
  await assert.rejects(unlocked.putContext({ slot: 'blocked', body: 'no' }), /graduation is in progress/i);
  fs.unlinkSync(paths.gradPath);

  fs.writeFileSync(paths.storePath, '{"corrupt":');
  await assert.rejects(LocalWorkspaceClient.unlock({ workspaceId: wid, password: pw2, stateDir }), CryptoError);
  const preview = await LocalWorkspaceClient.restoreBackup({ workspaceId: wid, password: pw2, stateDir, confirmRestore: false });
  assert.equal(preview.requires_confirmation, true);
  assert.equal(preview.primary_write_seq, 'unavailable');
  const doneBak = await LocalWorkspaceClient.restoreBackup({ workspaceId: wid, password: pw2, stateDir, confirmRestore: true });
  assert.equal(doneBak.ok, true);
  assert.equal(doneBak.restored_write_seq, preview.backup_write_seq + 1);
  const reopened = await LocalWorkspaceClient.unlock({ workspaceId: wid, password: pw2, stateDir });
  assert.equal(reopened.lastWriteSeq, doneBak.restored_write_seq);

  const savedBytes = fs.readFileSync(paths.storePath);
  await reopened.putContext({ slot: 'seq-bump', body: 'v2' });
  fs.writeFileSync(paths.storePath, savedBytes);
  await assert.rejects(reopened.getContext('seq-bump'), err => err instanceof ProtocolError && /rollback/i.test(err.message));
  reopened.wipeKeys();
  assert.equal(reopened.keysByEpoch.size, 0);

  fs.writeFileSync(paths.storePath, '{"corrupt":');
  const recRestore = await LocalWorkspaceClient.restoreLocalRecovery({
    record: readRecoveryFile(recPath),
    password: pw2,
    stateDir,
    confirmOverwrite: true
  });
  assert.equal((await recRestore.client.getContext('projects/app')).body, 'updated local');
  await assert.rejects(
    recRestore.client._mutate(s => {
      s.contexts.push({ cid: 999, slot: 'phantom/slot', title: 'p', body: 'x', tags: [], rev: 1, key_epoch: 1 });
      throw new ValidationError('forced abort');
    }),
    ValidationError
  );
  assert.equal(await recRestore.client.getContext('phantom/slot'), null);
  recRestore.client.wipeKeys();
});
