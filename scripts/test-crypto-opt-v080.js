import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PUBLIC_DNS } from './mock-http.js';
import {
  bigIntTo32,
  buildSolanaTransferTx,
  evmAddressFromPriv,
  keccak256,
  parsePrivHex32,
  privToEvmPub64,
  signEvmTx1559,
  signSecp256k1,
  signSolanaWireTx,
  verifySecp256k1
} from '../lib/chains.js';
import { openChatStore } from '../lib/chat-sync-io.js';
import { createChatSyncEngine } from '../lib/chat-sync.js';
import { AgentCloudClient, isLocalOnlyContext } from '../lib/client.js';
import { resourceComputeValidatorSetHash, runResourceCompute, verifyResourceComputeFinished } from '../lib/compute.js';
import {
  computeSlotTag,
  createVaultV2,
  deriveAddressFromPub,
  derivePasswordKek,
  encryptE2E3,
  encryptJsonE2E3,
  generateEpochBundle,
  generateWallet,
  inspectWrapKdf,
  normalizeWallet,
  openVaultV2,
  recordAad,
  sha256Hex,
  unwrapEpochWithPassword,
  wrapEpochForMember,
  wrapEpochWithPassword
} from '../lib/crypto.js';
import { syncDocsFromHttp } from '../lib/docs-sync.js';
import { preflightPackBuffer } from '../lib/git-checkout.js';
import { NETWORKS } from '../lib/networks.js';
import {
  computeStealthTag,
  ed25519SeedToX25519Private,
  fetchOctraEncryptedBalance,
  scanAllStealthOutputs,
  scanOctraStealthOutputs,
  stealthSharedSecret,
  submitPvacAction,
  x25519SharedSecret
} from '../lib/octra-privacy.js';
import { Rpc, Signer, txSigningPayload } from '../lib/rpc.js';
import { ownerSessionToken, sessionCall, startSessionServer } from '../lib/session.js';
import { assertSafeRpcEndpoint, pinnedFetch, resolveSafeEndpoint } from '../lib/ssrf.js';
import { createPainter, width } from '../lib/terminal.js';
import { normalizeChain, signAndBroadcastChainTx } from '../lib/wallets.js';
import { signPreparedEvm } from '../lib/wallets-tx.js';
import { encodeFrame, SESSION_PROTOCOL } from '../lib/wire-protocol.js';

const SALT = '0123456789abcdef0123456789abcdef';
const SALT2 = 'fedcba9876543210fedcba9876543210';
const PW_OLD = 'old-owner-passphrase-2026!';
const PW_NEW = 'new-owner-passphrase-2026!';

test('CO-01: rotateKeyEpoch preflights before changePassword, wraps E+1 under newPassword/newSalt, guards epoch drift & changePassword null password', async () => {
  const owner = generateWallet();
  const circleId = generateWallet().address;
  const b1 = generateEpochBundle();
  const calls = [];
  const pw1 = wrapEpochWithPassword(b1.raw, PW_OLD, circleId, SALT, 1, null, { logN: 14, r: 8, p: 1 });
  const metaCt = encryptJsonE2E3(b1.encKey, 1, { name: 'rot-test' }, recordAad(circleId, 1, 'meta'));
  let activeSalt = SALT;
  let activeWraps = [{ epoch: 1, wrap: pw1 }];
  let onchainEpoch = 1;
  const client = new AgentCloudClient({
    rpcUrl: 'https://offline.invalid',
    network: 'devnet',
    circleId,
    signer: owner,
    ownerAddress: owner.address,
    password: PW_OLD,
    keyEpoch: 1,
    keysByEpoch: new Map([[1, b1.encKey]]),
    slotKey: b1.slotKey
  });
  client._view = async method => {
    if (method === 'get_meta')
      return {
        owner: owner.address,
        version: 'octracloud-wasm/1.3',
        key_epoch: onchainEpoch,
        salt: activeSalt,
        enc_meta: metaCt
      };
    if (method === 'get_members')
      return { total: 1, truncated: false, members: [{ addr: owner.address, allowed: true, enc_pubkey: '' }] };
    if (method === 'get_epoch_keys')
      return { key_epoch: onchainEpoch, salt: activeSalt, pw_wraps: activeWraps, member_wraps: [] };
    if (method === 'get_vault') return { exists: false };
    return null;
  };
  client._write = async (method, params) => {
    calls.push({ method, params });
    if (method === 'update_pw_wraps') {
      activeSalt = params[0];
      activeWraps = [{ epoch: 1, wrap: params[1].split(' ')[1] }];
    }
    return { ok: true, tx_hash: 'tx-' + method, epoch: 2 };
  };
  await assert.rejects(() => client.rotateKeyEpoch({ password: PW_OLD, newPassword: PW_NEW, revokeAddr: 'bad' }), /revokeAddr/);
  assert.equal(calls.length, 0);

  const res = await client.rotateKeyEpoch({ password: PW_OLD, newPassword: PW_NEW });
  assert.equal(res.ok, true);
  assert.equal(res.password_rotated, true);
  assert.deepEqual(
    calls.map(c => c.method),
    ['update_pw_wraps', 'rotate_key_epoch']
  );
  const newSalt = calls[0].params[0];
  const ep2Wrap = calls[1].params[1];
  assert.notEqual(newSalt, SALT);
  assert.throws(() => unwrapEpochWithPassword(ep2Wrap, PW_OLD, circleId, SALT, 2), /wrong cloud password/);
  assert.throws(() => unwrapEpochWithPassword(ep2Wrap, PW_OLD, circleId, newSalt, 2), /wrong cloud password/);
  const unwrapped = unwrapEpochWithPassword(ep2Wrap, PW_NEW, circleId, newSalt, 2);
  assert.deepEqual(unwrapped.encKey, client.keysByEpoch.get(2));

  onchainEpoch = 5;
  const restored = AgentCloudClient.fromSessionState(client.exportSessionState());
  restored._view = client._view;
  await assert.rejects(() => restored.changePassword('another-passphrase-2026!'), /key epoch advanced/);
});

test('CO-01: KDF bounds (including MAX_SCRYPT_WORK), cache-key isolation, canonical base64, delimiter & ownerSessionToken guards', () => {
  const w = generateWallet();
  const cid = generateWallet().address;
  const cid2 = generateWallet().address;
  const b1 = generateEpochBundle();
  assert.throws(() => createVaultV2(w, PW_OLD, { logN: 13, r: 8, p: 1 }), /invalid scrypt parameters/);
  assert.throws(() => createVaultV2(w, PW_OLD, { logN: 18, r: 8, p: 1 }), /scrypt memory limit exceeded/);
  assert.throws(() => createVaultV2(w, PW_OLD, { logN: 17, r: 8, p: 5 }), /scrypt memory limit exceeded/);
  assert.throws(() => derivePasswordKek(PW_OLD, cid, ''), /invalid salt/);
  assert.throws(() => derivePasswordKek(PW_OLD, 'bad:circle', SALT), /invalid circleId/);
  assert.throws(() => deriveAddressFromPub('not-a-buffer'), /Ed25519 public key must be 32 bytes/);
  const v = createVaultV2(w, PW_OLD, { logN: 14, r: 8, p: 1 });
  assert.equal(inspectWrapKdf(v + '!'), 'unknown');
  assert.throws(() => openVaultV2(v + '!', PW_OLD), /corrupt vault/);
  const cache = new Map();
  const pwA = wrapEpochWithPassword(b1.raw, PW_OLD, cid, SALT, 1, cache, { logN: 14, r: 8, p: 1 });
  const pwB = wrapEpochWithPassword(b1.raw, PW_OLD, cid, SALT2, 1, cache, { logN: 14, r: 8, p: 1 });
  const pwC = wrapEpochWithPassword(b1.raw, PW_OLD, cid2, SALT, 1, cache, { logN: 14, r: 8, p: 1 });
  assert.equal(cache.size, 3);
  assert.deepEqual(unwrapEpochWithPassword(pwA, PW_OLD, cid, SALT, 1, cache).encKey, b1.encKey);
  assert.deepEqual(unwrapEpochWithPassword(pwB, PW_OLD, cid, SALT2, 1, cache).encKey, b1.encKey);
  assert.deepEqual(unwrapEpochWithPassword(pwC, PW_OLD, cid2, SALT, 1, cache).encKey, b1.encKey);
  assert.throws(() => unwrapEpochWithPassword(pwA + '==', PW_OLD, cid, SALT, 1), /corrupt PW1 wrap/);
  assert.throws(() => normalizeWallet({ private_key: w.private_key + '!', public_key: w.public_key }), /must be 32 bytes/);
  assert.throws(
    () => normalizeWallet({ private_key: w.private_key.slice(0, 10) + ' ' + w.private_key.slice(10) }),
    /must be 32 bytes/
  );
  assert.throws(
    () => ownerSessionToken({ signer: { privB64: w.private_key } }, { session_id: '', circle_id: cid, rpc_url: 'https://x' }),
    /unlock the same workspace as its owner/
  );
  assert.throws(
    () => ownerSessionToken({ signer: null }, { session_id: 's1', circle_id: cid, rpc_url: 'https://x' }),
    /unlock the same workspace as its owner/
  );
});

test('CO-02: cross-epoch blob transplant, missing blob fields, handoff spoofing, listContexts hidden slot, P-256 prefix, chat store close', async () => {
  const owner = generateWallet();
  const cid = generateWallet().address;
  const b1 = generateEpochBundle();
  const b2 = generateEpochBundle(b1.slotKey);
  const client = new AgentCloudClient({
    rpcUrl: 'https://offline.invalid',
    network: 'devnet',
    circleId: cid,
    signer: owner,
    ownerAddress: owner.address,
    keyEpoch: 2,
    keysByEpoch: new Map([
      [1, b1.encKey],
      [2, b2.encKey]
    ]),
    slotKey: b1.slotKey
  });
  const ep1Blob = encryptE2E3(b1.encKey, 1, 'epoch-1-secret', recordAad(cid, 1, 'blob'));
  const ep2Blob = encryptE2E3(b2.encKey, 2, 'epoch-2-secret', recordAad(cid, 2, 'blob'));
  const ep2Slot = 'notes/transplant';
  const ep2Tag = computeSlotTag(b1.slotKey, ep2Slot);
  const ep2Ctx = encryptJsonE2E3(
    b2.encKey,
    2,
    { slot: ep2Slot, blob_ids: [1], bytes: 14, sha256: sha256Hex('epoch-1-secret') },
    recordAad(cid, 2, 'ctx', ep2Tag)
  );
  const ep2BadShaCtx = encryptJsonE2E3(
    b2.encKey,
    2,
    { slot: ep2Slot, blob_ids: [1], bytes: 14, sha256: sha256Hex('different-body') },
    recordAad(cid, 2, 'ctx', ep2Tag)
  );
  const ep1FutureCtx = encryptJsonE2E3(
    b1.encKey,
    1,
    { slot: ep2Slot, blob_ids: [2], bytes: 14, sha256: sha256Hex('epoch-2-secret') },
    recordAad(cid, 1, 'ctx', ep2Tag)
  );
  const histSlot = `/RECORDS/HISTORY/${cid}/`;
  const histTag = computeSlotTag(b1.slotKey, histSlot);
  const histCt = encryptJsonE2E3(
    b2.encKey,
    2,
    { slot: histSlot, body: 'hidden', bytes: 6, sha256: sha256Hex('hidden') },
    recordAad(cid, 2, 'ctx', histTag)
  );
  client._read = async (method, params) => {
    if (method === 'get_blob') return { payload: params?.[0] === 2 ? ep2Blob : ep1Blob };
    if (method === 'list_contexts')
      return { total: 1, epoch: 2, next_cursor: 0, contexts: [{ cid: 2, rev: 1, slot_tag: histTag, payload: histCt }] };
    return null;
  };
  const legacyRotationOk = await client._decryptContextRecord({ cid: 1, rev: 1, slot_tag: ep2Tag, payload: ep2Ctx });
  assert.equal(legacyRotationOk.body, 'epoch-1-secret');
  await assert.rejects(
    () => client._decryptContextRecord({ cid: 1, rev: 1, slot_tag: ep2Tag, payload: ep2BadShaCtx }),
    /sha256 mismatch/i
  );
  await assert.rejects(
    () => client._decryptContextRecord({ cid: 1, rev: 1, slot_tag: ep2Tag, payload: ep1FutureCtx }),
    /missing key|decrypt|authentication/i
  );
  const missingShaCtx = encryptJsonE2E3(
    b2.encKey,
    2,
    { slot: ep2Slot, blob_ids: [1], bytes: 14 },
    recordAad(cid, 2, 'ctx', ep2Tag)
  );
  await assert.rejects(
    () => client._decryptContextRecord({ cid: 1, rev: 1, slot_tag: ep2Tag, payload: missingShaCtx }),
    /missing sha256 digest/
  );
  const missingBytesCtx = encryptJsonE2E3(
    b2.encKey,
    2,
    { slot: ep2Slot, blob_ids: [1], sha256: sha256Hex('epoch-1-secret') },
    recordAad(cid, 2, 'ctx', ep2Tag)
  );
  await assert.rejects(
    () => client._decryptContextRecord({ cid: 1, rev: 1, slot_tag: ep2Tag, payload: missingBytesCtx }),
    /missing byte length/
  );

  const memberAddr = generateWallet().address;
  const spoofNoteCt = encryptJsonE2E3(
    b2.encKey,
    2,
    { body: 'hi', author: owner.address, seq: 999, created: 1 },
    recordAad(cid, 2, 'handoff_note', '7')
  );
  const openedNote = client._openNote(7, { seq: 1, created: 42, author: memberAddr, payload: spoofNoteCt }, true);
  assert.equal(openedNote.author, memberAddr);
  assert.equal(openedNote.seq, 1);
  assert.equal(openedNote.created, 42);

  const spoofHandoffCt = encryptJsonE2E3(
    b2.encKey,
    2,
    { title: 't', from_agent: 'codex', to_agent: 'claude', author: owner.address },
    recordAad(cid, 2, 'handoff')
  );
  assert.throws(
    () => client._decryptHandoffRecord({ hid: 1, status: 0, priority: 1, author: memberAddr, payload: spoofHandoffCt }),
    /handoff author mismatch/
  );

  const listed = await client.listContexts({ limit: 10 });
  assert.equal(listed.contexts.length, 0);

  const hybridPub = Buffer.concat([Buffer.from([0x06]), crypto.randomBytes(64)]).toString('base64');
  await assert.rejects(() => wrapEpochForMember(b1.raw, hybridPub, cid, 1, memberAddr, owner), /uncompressed canonical base64/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-chat-close-'));
  try {
    const store = openChatStore({ client, network: 'devnet', stateDir: tmpDir });
    store.close();
    assert.equal(store.stopped, true);
    assert.equal(store.acquire(), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CO-03: cross-network wallet guard, RFC 6979 KAT + low-S, Solana v0 ALT bounds, accessList/uint, txSigningPayload', async () => {
  const w = generateWallet();
  const devSigner = new Signer(new Rpc('https://devnet.octrascan.io/rpc', 'devnet'), w);
  await assert.rejects(
    () =>
      signAndBroadcastChainTx({
        walletSecretValue: '',
        octraSigner: devSigner,
        prepared: { family: 'octra', chain: 'octra', from: w.address, to: generateWallet().address, amount_raw: '1000' }
      }),
    /network mismatch/
  );
  await assert.rejects(
    () =>
      signAndBroadcastChainTx({
        walletSecretValue: JSON.stringify(w),
        prepared: { family: 'octra', chain: 'octra-bogus', from: w.address, to: generateWallet().address, amount_raw: '1000' }
      }),
    /unsupported chain/
  );

  const c = new AgentCloudClient({
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    network: 'devnet',
    circleId: generateWallet().address,
    signer: w,
    ownerAddress: w.address,
    keyEpoch: 1,
    keysByEpoch: new Map([[1, crypto.randomBytes(32)]]),
    slotKey: crypto.randomBytes(32)
  });
  c.resolveSigningWallet = async () => ({
    name: 'sep',
    chain: 'sepolia',
    address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
    value: JSON.stringify({ private_key_hex: '0x' + '00'.repeat(31) + '01' })
  });
  await assert.rejects(
    () =>
      c.executePreparedWalletTx('sep', {
        family: 'evm',
        chain: 'evm',
        chain_id: 1,
        from: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf'
      }),
    /chain mismatch/
  );

  const priv1 = parsePrivHex32('0x' + '00'.repeat(31) + '01');
  const kat = signSecp256k1(keccak256('sample'), priv1);
  assert.equal(kat.r.toString('hex'), '72ab8ee7992c54f386cd86ba3fb4f032932ac233716900c39a008aaf1202426d');
  assert.equal(kat.s.toString('hex'), '0c5ddddd42ee3523ac1ff057f68f7d419368af32b12911d2a0e2030dbaf428fe');
  assert.equal(kat.yParity, 1);

  const priv = parsePrivHex32('0x' + '11'.repeat(32));
  const from = evmAddressFromPriv(priv);
  assert.throws(
    () =>
      signPreparedEvm(priv, {
        chain: 'sepolia',
        chain_id: 1,
        from,
        to: from,
        nonce: 0,
        gas_limit: '21000',
        max_priority_fee_wei: '1',
        max_fee_wei: '2',
        amount_raw: '0',
        data: '0x'
      }),
    /EVM chain_id mismatch/
  );
  assert.throws(
    () =>
      signEvmTx1559(priv, {
        chainId: 1,
        nonce: 0,
        maxPriorityFeePerGas: 1n,
        maxFeePerGas: 2n,
        gasLimit: '   ',
        to: from,
        value: 0n,
        data: '0x'
      }),
    /invalid EVM gasLimit/
  );
  const txWithAccess = signEvmTx1559(priv, {
    chainId: 1,
    nonce: 0,
    maxPriorityFeePerGas: 1n,
    maxFeePerGas: 2n,
    gasLimit: 25000n,
    to: from,
    value: 0n,
    data: '0x',
    accessList: [{ address: from, storageKeys: ['0x' + 'ab'.repeat(32)] }]
  });
  assert.ok(Buffer.from(txWithAccess.raw_tx.slice(2), 'hex').includes(Buffer.from('ab'.repeat(32), 'hex')));

  const msgHash = crypto.createHash('sha256').update('octra-secp256k1-test').digest();
  const sig = signSecp256k1(msgHash, priv);
  const pub64 = privToEvmPub64(priv);
  assert.equal(verifySecp256k1(msgHash, sig.r, sig.s, pub64), true);
  const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const highS = bigIntTo32(SECP_N - BigInt('0x' + sig.s.toString('hex')));
  assert.equal(verifySecp256k1(msgHash, sig.r, highS, pub64), false);
  assert.equal(verifySecp256k1(msgHash, sig.r, highS, pub64, { allowHighS: true }), true);

  const seed32 = crypto.randomBytes(32);
  const validSol = buildSolanaTransferTx({
    seed32,
    toAddress: '11111111111111111111111111111111',
    lamports: 1000n,
    recentBlockhash: '11111111111111111111111111111111'
  });
  assert.ok(signSolanaWireTx({ seed32, txB64: validSol.raw_b64 }).signature);
  const trailingRaw = Buffer.concat([validSol.raw, Buffer.from([0x99])]);
  assert.throws(() => signSolanaWireTx({ seed32, txB64: trailingRaw.toString('base64') }), /trailing bytes/);

  const pub32 = validSol.raw.subarray(69, 101);
  const v0OobMsg = Buffer.concat([
    Buffer.from([0x80, 1, 0, 1, 2]),
    pub32,
    Buffer.alloc(32, 0),
    Buffer.alloc(32, 1),
    Buffer.from([1, 1, 1, 200, 0, 0])
  ]);
  const v0OobRaw = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 0), v0OobMsg]);
  assert.throws(() => signSolanaWireTx({ seed32, txB64: v0OobRaw.toString('base64') }), /account index out of bounds/);

  const v0EmptyAltMsg = Buffer.concat([
    Buffer.from([0x80, 1, 0, 1, 2]),
    pub32,
    Buffer.alloc(32, 0),
    Buffer.alloc(32, 1),
    Buffer.from([1, 1, 1, 0, 0, 1]),
    Buffer.alloc(32, 2),
    Buffer.from([0, 0])
  ]);
  const v0EmptyAltRaw = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 0), v0EmptyAltMsg]);
  assert.throws(() => signSolanaWireTx({ seed32, txB64: v0EmptyAltRaw.toString('base64') }), /empty Solana address lookup/);

  const v0OkMsg = Buffer.concat([
    Buffer.from([0x80, 1, 0, 1, 2]),
    pub32,
    Buffer.alloc(32, 0),
    Buffer.alloc(32, 1),
    Buffer.from([1, 1, 1, 2, 0, 1]),
    Buffer.alloc(32, 2),
    Buffer.from([1, 0, 0])
  ]);
  const v0OkRaw = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 0), v0OkMsg]);
  assert.ok(signSolanaWireTx({ seed32, txB64: v0OkRaw.toString('base64') }).signature);

  assert.equal(normalizeChain('solana').validateAddress('1'.repeat(24)), false);
  assert.equal(normalizeChain('solana').validateAddress('11111111111111111111111111111111'), true);
  assert.throws(
    () =>
      txSigningPayload({
        from: w.address,
        to: generateWallet().address,
        amount: '1',
        nonce: '1, "evil": true',
        ou: '1000',
        timestamp: 1700000000
      }),
    /non-negative integer/
  );
});

test('CO-04: compute guards, PVAC negative/URL guards, stealth cursor ProtocolError & dedup, git pack SHA-1, cross-origin ETag + 304, X25519 zero', async () => {
  const signer = new Signer(new Rpc('https://devnet.octrascan.io/rpc', 'devnet'), generateWallet());
  const valWallet = generateWallet();
  const rawProof = {
    chain_id: NETWORKS.devnet.chain_id,
    weighted: false,
    n: 1,
    f: 0,
    quorum: 1,
    validators: [{ address: valWallet.address, pubkey: valWallet.public_key }]
  };
  const proof = { ...rawProof, validator_set_hash: resourceComputeValidatorSetHash(rawProof).toString('hex') };
  const h = '1'.repeat(64);
  const baseParams = {
    rpc: null,
    signer,
    circle_id: generateWallet().address,
    method: 'infer',
    graph_root: h,
    model_root: h,
    program_root: h,
    executor_root: h,
    expected_validator_set_hash: proof.validator_set_hash,
    pollIntervalMs: 1,
    maxPolls: 3
  };
  let statusCalls = 0;
  let pollCalls = 0;
  const makeRpc = (submitNode, headEpochFn) => ({
    network: 'devnet',
    async call(method) {
      if (method === 'node_status') {
        statusCalls++;
        return {
          result: { chain_id: NETWORKS.devnet.chain_id, head_epoch: headEpochFn(statusCalls), state_root: 'a'.repeat(64) }
        };
      }
      if (method === 'octra_validatorSetProof') return { result: proof };
      if (method === 'octra_circleComputeSubmit')
        return { result: { status: 'queued', job_id: 'b'.repeat(64), node_id: submitNode } };
      if (method === 'octra_circleComputeStatus') {
        pollCalls++;
        return { result: { status: 'waiting' } };
      }
      return { result: {} };
    }
  });
  await assert.rejects(
    () => runResourceCompute({ ...baseParams, rpc: makeRpc(generateWallet().address, () => 10) }),
    /untrusted node_id/
  );
  statusCalls = 0;
  await assert.rejects(
    () => runResourceCompute({ ...baseParams, rpc: makeRpc(valWallet.address, n => (n === 1 ? 10 : 999999)) }),
    /out of compute job window/
  );
  statusCalls = 0;
  pollCalls = 0;
  await assert.rejects(
    () => runResourceCompute({ ...baseParams, rpc: makeRpc(valWallet.address, () => 10) }),
    /timed out after 3 polls/
  );
  assert.equal(pollCalls, 3);
  assert.equal(statusCalls, 2);

  assert.throws(
    () =>
      verifyResourceComputeFinished(
        { status: 'finished', request: {}, selection: {}, certificate: {}, output_json: '{}' },
        proof,
        {
          chain_id: NETWORKS.devnet.chain_id,
          circle_id: baseParams.circle_id,
          model_epoch: 10n,
          model_state_root: h,
          graph_root: h,
          model_root: h,
          program_root: h,
          executor_root: h,
          caller: signer.address,
          caller_public_key: signer.pubB64,
          session_id: h,
          sequence: 0n,
          method_name: 'infer',
          params_json: '[]',
          valid_until: 20n,
          fuel_limit: 1000,
          guest_bytes: 1024,
          memory_bytes: 1024,
          max_output_bytes: 1024,
          unit_price: 1n,
          fee_cap: 1000n
        },
        {
          expectedValidatorSetHash: proof.validator_set_hash,
          trusted: { validator_set_hash: 'f'.repeat(64), chain_id: NETWORKS.devnet.chain_id, validators: new Map() }
        }
      ),
    /does not match pinned hash/
  );

  await assert.rejects(() => submitPvacAction('http://127.0.0.1:8787#evil', 'encrypt', {}), /query parameters or fragments/);
  await assert.rejects(() => submitPvacAction('http://remote.example:8787', 'encrypt', {}, { allowRemote: true }), /https/);
  let pvacPayload = { encrypted_balance: '-5' };
  const pvacSrv = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(pvacPayload));
  });
  await new Promise(r => pvacSrv.listen(0, '127.0.0.1', r));
  try {
    const port = pvacSrv.address().port;
    const w = generateWallet();
    const callEnc = () =>
      fetchOctraEncryptedBalance({
        rpc: {
          async call() {
            return { result: { cipher: 'abc', has_pvac_pubkey: true } };
          }
        },
        address: w.address,
        privateKeyB64: w.private_key,
        publicKeyB64: w.public_key,
        pvacUrl: `http://127.0.0.1:${port}`
      });
    assert.match((await callEnc()).pvac_error || '', /invalid encrypted balance/);
    pvacPayload = { encrypted_balance: 'not-a-number' };
    assert.match((await callEnc()).pvac_error || '', /invalid encrypted balance/);
  } finally {
    await new Promise(r => pvacSrv.close(r));
  }

  let stealthPage = 0;
  const wStealth = generateWallet();
  await assert.rejects(
    () =>
      scanOctraStealthOutputs({
        privateKeyB64: wStealth.private_key,
        rpc: {
          async call() {
            stealthPage++;
            return { result: { outputs: [], has_more: true, next_before_id: stealthPage % 2 ? 10 : 12 } };
          }
        }
      }),
    /cursor did not advance/
  );

  const eph = crypto.generateKeyPairSync('x25519');
  const ephPubRaw = eph.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const myXsk = ed25519SeedToX25519Private(wStealth.private_key);
  const shared = stealthSharedSecret(myXsk, ephPubRaw);
  const tag = computeStealthTag(shared);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', shared, nonce);
  const plain = Buffer.alloc(40);
  plain.writeBigUInt64LE(2500000n, 0);
  const encAmount = Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString('base64');
  const dupOut = {
    id: 7,
    tx_hash: 'tx7',
    claimed: 0,
    eph_pub: ephPubRaw.toString('base64'),
    stealth_tag: tag,
    enc_amount: encAmount
  };
  const deduped = await scanOctraStealthOutputs({
    privateKeyB64: wStealth.private_key,
    rpc: {
      async call() {
        return { result: { outputs: [dupOut, dupOut], has_more: false, next_before_id: 0 } };
      }
    }
  });
  assert.equal(deduped.claimable.length, 1);

  const badPack = Buffer.concat([Buffer.from('PACK\x00\x00\x00\x02\x00\x00\x00\x00', 'binary'), Buffer.alloc(20, 0xaa)]);
  assert.throws(() => preflightPackBuffer(badPack), /invalid git pack checksum/);
  assert.throws(() => x25519SharedSecret(crypto.randomBytes(32), Buffer.alloc(32, 0)), /X25519 key agreement failed|all-zero/i);

  const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-etag-'));
  try {
    const sameLlms = '# Octra\n\n## Overview\n\nhttps://docs.octra.org/overview/\n\nHello world\n';
    const sha = sha256Hex(sameLlms);
    let seenHeaders = {};
    const makeFetch =
      (etag, status = 200) =>
      async (url, init) => {
        if (url.endsWith('/release.json')) {
          seenHeaders = init?.headers || {};
          if (status === 304) return { ok: false, status: 304, headers: new Headers() };
          return {
            ok: true,
            status: 200,
            headers: new Headers({ etag }),
            arrayBuffer: async () => Buffer.from(JSON.stringify({ commit: '1', files: { 'llms.txt': sha } }))
          };
        }
        return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => Buffer.from(sameLlms) };
      };
    await syncDocsFromHttp({
      baseUrl: 'https://mock.local',
      stateDir: docsDir,
      fetchFn: makeFetch('"etag-1"'),
      lookupFn: PUBLIC_DNS,
      allowCustomOrigin: true
    });
    await assert.rejects(
      () =>
        syncDocsFromHttp({
          baseUrl: 'https://mock.local',
          stateDir: docsDir,
          force: true,
          fetchFn: makeFetch('"etag-1"', 304),
          lookupFn: PUBLIC_DNS,
          allowCustomOrigin: true
        }),
      /HTTP 304/
    );
    await syncDocsFromHttp({
      baseUrl: 'https://other.invalid',
      stateDir: docsDir,
      fetchFn: makeFetch('"etag-2"'),
      lookupFn: PUBLIC_DNS,
      allowCustomOrigin: true
    });
    assert.equal(seenHeaders['If-None-Match'], undefined);
    const savedManifest = JSON.parse(fs.readFileSync(path.join(docsDir, 'docs-cache', 'manifest.json'), 'utf8'));
    assert.equal(savedManifest.base_url, 'https://other.invalid');
    assert.equal(savedManifest.etag, '"etag-2"');
  } finally {
    fs.rmSync(docsDir, { recursive: true, force: true });
  }
});

test('CO-05: non-owner status, full IMDS SSRF blocks, daemon idle eviction/pipeline/buffer cap, pre-pagination ctx/handoff/secret', async () => {
  assert.equal(isLocalOnlyContext({ tags: [' local-only '] }), true);
  assert.throws(() => assertSafeRpcEndpoint('http://0.0.0.0:8545'), /blocked RPC endpoint/);
  assert.throws(() => assertSafeRpcEndpoint('http://[::]:8545'), /blocked RPC endpoint/);
  for (const ip of ['169.254.169.254', '168.63.129.16', '100.100.100.200', 'fd00:ec2::254', 'fd00:4004:400::1', '0.0.0.0']) {
    const family = ip.includes(':') ? 6 : 4;
    await assert.rejects(
      () =>
        resolveSafeEndpoint('https://rebind.example/rpc', {
          allowPrivate: true,
          lookupFn: async () => [{ address: ip, family }]
        }),
      /blocked host resolving to disallowed IP/
    );
  }
  for (const ip of ['192.0.0.1', '198.18.0.1']) {
    await assert.rejects(
      () =>
        resolveSafeEndpoint('https://rebind.example/rpc', {
          allowPrivate: false,
          lookupFn: async () => [{ address: ip, family: 4 }]
        }),
      /blocked host resolving to disallowed IP/
    );
  }

  let encCalls = 0;
  const fakeSecrets = Array.from({ length: 35 }, (_, i) => ({
    sid: i + 1,
    name: `s${i + 1}`,
    kind: 'secret',
    policy: i === 34 ? 'agent-readable' : 'owner-only',
    archived: false
  }));
  const fakeContexts = Array.from({ length: 30 }, (_, i) => ({
    cid: i + 1,
    slot: i === 29 ? 'memory/public' : `memory/priv-${i}`,
    tags: i === 29 ? [] : [' local-only ']
  }));
  const fakeHandoffs = Array.from({ length: 30 }, (_, i) => ({
    hid: i + 1,
    title: `h${i + 1}`,
    to_agent: i === 29 ? 'codex' : 'local',
    private: i !== 29
  }));
  const w = generateWallet();
  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    network: 'devnet',
    handle: 'owner',
    keyEpoch: 1,
    signer: { address: w.address, pubB64: w.public_key, privB64: w.private_key },
    async getStatus({ includeEncrypted = true } = {}) {
      if (includeEncrypted) encCalls++;
      return {
        encrypted_status: includeEncrypted ? 'decrypted' : 'owner_only',
        encrypted_balance: includeEncrypted ? '10' : null
      };
    },
    async listSecrets({ page = 1, limit = 30 } = {}) {
      const start = (page - 1) * limit;
      return {
        total: fakeSecrets.length,
        page,
        limit,
        truncated: start + limit < fakeSecrets.length,
        secrets: fakeSecrets.slice(start, start + limit)
      };
    },
    async listContexts({ page = 1, limit = 25 } = {}) {
      const start = (page - 1) * limit;
      return {
        total: fakeContexts.length,
        page,
        limit,
        truncated: start + limit < fakeContexts.length,
        contexts: fakeContexts.slice(start, start + limit)
      };
    },
    async listHandoffs({ page = 1, limit = 25 } = {}) {
      const start = (page - 1) * limit;
      return {
        total: fakeHandoffs.length,
        page,
        limit,
        truncated: start + limit < fakeHandoffs.length,
        handoffs: fakeHandoffs.slice(start, start + limit)
      };
    }
  };
  const tmpSockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-co05-'));
  const sockPath = path.join(tmpSockDir, 's.sock');
  const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 60, writePid: false, ownerToken: 'tok-co05' });
  const sockets = [];
  try {
    const agentStatus = await sessionCall('status', { session_id: srv.sessionId }, sockPath);
    assert.equal(agentStatus.encrypted_status, 'owner_only');
    assert.equal(encCalls, 0);
    const ownerStatus = await sessionCall('status', { session_id: srv.sessionId, owner_token: 'tok-co05' }, sockPath);
    assert.equal(ownerStatus.encrypted_status, 'decrypted');
    assert.equal(encCalls, 1);

    const listedS = await sessionCall('secret_list', { session_id: srv.sessionId, page: 1, limit: 10 }, sockPath);
    assert.equal(listedS.total, 1);
    assert.equal(listedS.secrets[0].name, 's35');
    const listedC = await sessionCall('ctx_list', { session_id: srv.sessionId, page: 1, limit: 10 }, sockPath);
    assert.equal(listedC.total, 1);
    assert.equal(listedC.contexts[0].slot, 'memory/public');
    const listedH = await sessionCall('handoff_list', { session_id: srv.sessionId, page: 1, limit: 10 }, sockPath);
    assert.equal(listedH.total, 1);
    assert.equal(listedH.handoffs[0].hid, 30);

    const burstRes = await new Promise((resolve, reject) => {
      const s = net.createConnection(sockPath);
      let buf = '';
      s.on('connect', () => s.write(encodeFrame({ v: SESSION_PROTOCOL, req_id: 1, op: 'ping', params: {} }).repeat(25)));
      s.on('data', chunk => (buf += chunk.toString('utf8')));
      s.on('end', () => resolve(buf));
      s.on('error', reject);
    });
    assert.match(burstRes, /too many pipelined requests/);

    const capSockets = [];
    const bigPartial = Buffer.alloc(24 * 1024 * 1024, 0x61);
    for (let i = 0; i < 2; i++) {
      const s = net.createConnection(sockPath);
      await new Promise((res, rej) => s.once('connect', res).once('error', rej));
      await new Promise(res => s.write(bigPartial, res));
      capSockets.push(s);
    }
    await new Promise(r => setTimeout(r, 80));
    const capRes = await new Promise((resolve, reject) => {
      const s = net.createConnection(sockPath);
      let buf = '';
      s.on('connect', () => {
        const chunk1m = Buffer.alloc(1024 * 1024, 0x61);
        for (let i = 0; i < 24 && !s.destroyed; i++) s.write(chunk1m);
      });
      s.on('data', chunk => (buf += chunk.toString('utf8')));
      s.on('end', () => resolve(buf));
      s.on('close', () => resolve(buf));
      s.on('error', err => {
        if (!['EPIPE', 'ECONNRESET'].includes(err.code)) reject(err);
      });
    });
    for (const s of capSockets) s.destroy();
    assert.match(capRes, /daemon frame buffer cap exceeded/);

    for (let i = 0; i < 64; i++) {
      const s = net.createConnection(sockPath);
      await new Promise((res, rej) => s.once('connect', res).once('error', rej));
      sockets.push(s);
    }
    const locked = await sessionCall('lock', { session_id: srv.sessionId, owner_token: 'tok-co05' }, sockPath);
    assert.equal(locked.locked, true);
  } finally {
    for (const s of sockets) s.destroy();
    await srv.close();
    fs.rmSync(tmpSockDir, { recursive: true, force: true });
  }
});

test('CO-06..09: keccak multi-block, 4 MiB line MCP perf, fatal oversized LSP header, CLI fast-path guards, keycap width, painter parity', async () => {
  assert.equal(keccak256('').toString('hex'), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(keccak256('abc').toString('hex'), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  assert.equal(keccak256('transfer(address,uint256)').toString('hex').slice(0, 8), 'a9059cbb');
  assert.equal(keccak256('burnToOctra(string,uint256)').toString('hex').slice(0, 8), 'e3e3aed0');
  assert.equal(
    keccak256(Buffer.alloc(135, 0x61)).toString('hex'),
    '34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446'
  );
  assert.equal(
    keccak256(Buffer.alloc(136, 0x61)).toString('hex'),
    'a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e'
  );
  assert.equal(
    keccak256(Buffer.alloc(137, 0x61)).toString('hex'),
    'd869f639c7046b4929fc92a4d988a8b22c55fbadb802c0c66ebcd484f1915f39'
  );
  assert.equal(
    keccak256(Buffer.alloc(272, 0x61)).toString('hex'),
    'cf7fcd4f705ee749930d19ca84561a9bf62516bd90a471545fa2f49fdc7e63c8'
  );

  const prefix = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"pad":"';
  const suffix = '"}}\n';
  const payload = prefix + 'x'.repeat(4 * 1024 * 1024 - prefix.length - suffix.length) + suffix;
  const t0 = performance.now();
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('cli/cloud.js'), 'mcp-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', d => (stdout += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', () => resolve(stdout));
    for (let i = 0; i < payload.length; i += 512) child.stdin.write(payload.slice(i, i + 512));
    child.stdin.end();
  });
  const ms = performance.now() - t0;
  assert.ok(ms < 1500, `4 MiB 512B-chunked MCP line stdin took ${ms.toFixed(1)}ms`);
  assert.match(out, /"protocolVersion"/);

  const badHeader = `Content-Length: 45\r\nX-Pad: ${'a'.repeat(17000)}\r\n\r\n{"jsonrpc":"2.0","id":99,"method":"ping"}\n`;
  const lspRes = spawnSync(process.execPath, [path.resolve('cli/cloud.js'), 'mcp-server'], {
    input: badHeader,
    encoding: 'utf8',
    timeout: 4000
  });
  assert.match(lspRes.stdout, /-32600/);
  assert.equal(lspRes.stdout.includes('"id":99'), false);

  const blockedAgent = spawnSync(process.execPath, [path.resolve('cli/cloud.js'), '--as-agent=true', 'unlock'], {
    encoding: 'utf8',
    timeout: 4000
  });
  assert.notEqual(blockedAgent.status, 0);
  assert.match(blockedAgent.stderr, /requires the owner terminal/i);

  assert.equal(width('1\uFE0F\u20E3'), 2);
  assert.equal(width('#\uFE0F\u20E3'), 2);
  assert.equal(width('*\uFE0F\u20E3'), 2);

  const writes = [];
  const paint = createPainter({ write: s => writes.push(s) });
  paint(['row0', 'row1', 'row2'], 20, 3, false);
  const first = writes.pop();
  assert.ok(first.includes('row0') && first.includes('row1') && first.includes('row2'));
  paint(['row0', 'row1-edit', 'row2'], 20, 3, false);
  const second = writes.pop();
  assert.ok(second.includes('row1-edit'));
  assert.ok(!second.includes('row0'));
  assert.ok(!second.includes('row2'));

  const syncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-chatsync-retry-'));
  try {
    const syncClient = {
      circleId: generateWallet().address,
      network: 'devnet',
      slotKey: crypto.randomBytes(32),
      signer: { address: generateWallet().address },
      getContext: async () => null
    };
    const eng1 = createChatSyncEngine({ client: syncClient, network: 'devnet', stateDir: syncDir });
    eng1.setMode('sync', { maxBudgetOu: 50000 });
    eng1.stop();
    const store1 = openChatStore({ client: syncClient, network: 'devnet', stateDir: syncDir });
    assert.equal(store1.acquire(), true);
    store1.store.gen = 'initial';
    store1.store.inflight = {
      batch_id: 'bat_stale',
      gen: 'initial',
      head_submitting: true,
      tx_hash: null,
      charged_ou: 2000,
      msg_ids: ['m1']
    };
    assert.equal(store1.persist(), true);
    store1.close();
    const eng2 = createChatSyncEngine({ client: syncClient, network: 'devnet', stateDir: syncDir });
    assert.equal(eng2.getStatus().inflight?.batch_id, 'bat_stale');
    eng2.resume({ retryUnknown: true });
    assert.equal(eng2.getStatus().inflight, null);
    eng2.stop();
    const eng3 = createChatSyncEngine({ client: syncClient, network: 'devnet', stateDir: syncDir });
    assert.equal(eng3.getStatus().inflight, null);
    assert.equal(eng3.getStatus().spent_ou, 2000);
    eng3.stop();
  } finally {
    fs.rmSync(syncDir, { recursive: true, force: true });
  }

  await assert.rejects(
    () => scanAllStealthOutputs(async () => ({ scanned: 1, claimable: [], has_more: true, next_before_id: -5 })),
    err => err.code === 'ERR_PROTOCOL' && /did not advance/i.test(err.message)
  );
  await assert.rejects(
    () => scanAllStealthOutputs(async () => ({ scanned: 1, claimable: [], has_more: true, next_before_id: 0 })),
    err => err.code === 'ERR_PROTOCOL' && /did not advance/i.test(err.message)
  );

  const owner = generateWallet();
  const cid = generateWallet().address;
  const b1 = generateEpochBundle();
  const pwRpc = new Rpc('https://offline.invalid');
  const pwClient = new AgentCloudClient({
    rpcUrl: 'https://offline.invalid',
    network: 'devnet',
    circleId: cid,
    rpc: pwRpc,
    signer: new Signer(pwRpc, owner),
    password: null,
    keyEpoch: 1,
    encKey: b1.encKey,
    slotKey: b1.slotKey,
    keysByEpoch: new Map([[1, b1.encKey]])
  });
  pwClient._view = async method => (method === 'get_meta' ? { key_epoch: 1 } : { exists: true, handle: 'owner' });
  pwClient._write = async method => {
    if (method === 'update_pw_wraps') return { tx_hash: 'tx_wraps_ok' };
    if (method === 'register_vault') throw new Error('vault write boom');
    return { tx_hash: 'tx_other' };
  };
  await assert.rejects(
    () => pwClient.changePassword(PW_NEW),
    err =>
      /vault write boom/.test(err.message) &&
      err.details?.tx_hash === 'tx_wraps_ok' &&
      err.details?.rewrapped_epochs === 1 &&
      typeof err.details?.vault_v2 === 'string' &&
      err.details.vault_v2.startsWith('V2:')
  );

  let seenHeaders = null;
  let seenBody = '';
  const clServer = http.createServer((req, res) => {
    seenHeaders = { ...req.headers };
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seenBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
    });
  });
  await new Promise(resolve => clServer.listen(0, '127.0.0.1', resolve));
  try {
    const port = clServer.address().port;
    const utf8Body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'octra_runtimeVersion', params: ['октрa-🚀'] });
    const res = await pinnedFetch(
      `http://127.0.0.1:${port}/rpc`,
      { method: 'POST', headers: new Headers({ 'Content-Type': 'application/json' }), body: utf8Body },
      { allowPrivate: true }
    );
    assert.equal(res.status, 200);
    assert.equal(seenHeaders['content-length'], String(Buffer.byteLength(utf8Body, 'utf8')));
    assert.equal(seenHeaders['transfer-encoding'], undefined);
    assert.equal(seenBody, utf8Body);
  } finally {
    await new Promise(resolve => clServer.close(resolve));
  }
});
