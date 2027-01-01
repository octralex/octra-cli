#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentCloudClient, EXPECTED_WASM_VERSION } from '../lib/client.js';
import { writeAtomic } from '../lib/fs-safe.js';
import { deriveP256FromSeed } from '../lib/crypto.js';
import { Rpc, Signer } from '../lib/rpc.js';
import { saveLocalConfig } from '../lib/session.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = process.env.OCTRA_HOME || process.env.OCTRA_CLOUD_HOME || path.join(os.homedir(), '.octra');
const RPC_URL = process.env.OCTRA_CLOUD_RPC || 'https://devnet.octrascan.io/rpc';
const WASM_PATH = path.join(ROOT, 'dist', 'agent-cloud.wasm');
const OWNER_WALLET_PATH = path.join(STATE_DIR, 'devnet-owner.wallet.json');
const PEER_WALLET_PATH = path.join(STATE_DIR, 'devnet-peer.wallet.json');
const CREDS_PATH = path.join(STATE_DIR, 'devnet-credentials.json');
const DEPLOY_RECORD = path.join(ROOT, 'deployment.devnet.json');

async function main() {
  const ownerWallet = JSON.parse(fs.readFileSync(OWNER_WALLET_PATH, 'utf8'));
  const peerWallet = JSON.parse(fs.readFileSync(PEER_WALLET_PATH, 'utf8'));
  const wasmBytes = fs.readFileSync(WASM_PATH);
  const wasmSha = crypto.createHash('sha256').update(wasmBytes).digest('hex');

  const password = process.env.OCTRA_CLOUD_PASSWORD || `OctraCloud-${crypto.randomBytes(9).toString('base64url')}!`;
  const rpc = new Rpc(RPC_URL);
  const rt = await rpc.runtimeVersion(true);
  console.log(`Target network: ${rt.chain_id} (${RPC_URL})`);
  console.log(`WASM: ${wasmBytes.length} bytes (sha256=${wasmSha.slice(0, 16)}...)`);

  console.log('1. Deploying and initializing private password-protected Agent Cloud Circle...');
  const dep = await AgentCloudClient.deployNew({
    rpcUrl: RPC_URL,
    wallet: ownerWallet,
    wasmBytes,
    password,
    name: 'Octra Private Agent Cloud (Devnet v1)',
    description: 'Password-protected E2E3 encrypted context and handoff sharing for claude, codex, kimi, and agy',
    handle: 'owner',
    ownerLabel: 'owner-hub',
    privacyClass: 'public'
  });
  const circleId = dep.circle_id;
  const owner = dep.client;
  console.log(`   DEPLOYED circle_id=${circleId} deploy_tx=${dep.txs.deploy.slice(0, 14)} init_tx=${dep.txs.init.slice(0, 14)}`);

  console.log('2. Verifying password-only roaming unlock (zero local wallet file) + wrong-password rejection...');
  await assert.rejects(
    () => AgentCloudClient.unlock({ rpcUrl: RPC_URL, circleId, password: 'Wrong-Password-999999!', handle: 'owner' }),
    /wrong cloud password/
  );
  const roamed = await AgentCloudClient.unlock({ rpcUrl: RPC_URL, circleId, password, handle: 'owner' });
  assert.equal(roamed.signer.address, ownerWallet.address);
  assert.equal(roamed.keyEpoch, 1);
  const st0 = await roamed.getStatus();
  assert.equal(st0.info.name, 'Octra Private Agent Cloud (Devnet v1)');
  console.log('   OK roaming password unlock verified & wrong password rejected');

  console.log('3. Verifying strict onchain privacy & allowlist guards (reject plaintext + outsider)...');
  const peerSigner = new Signer(rpc, peerWallet);
  const outsiderRes = await peerSigner.circleCall(circleId, 'put_context', ['a'.repeat(32), 0, 0, 'E2E3:1:' + 'A'.repeat(48)]);
  assert.equal(outsiderRes.ok, false, 'unauthorized peer must be rejected onchain');
  const plainRes = await owner.signer.circleCall(circleId, 'put_context', ['a'.repeat(32), 0, 0, 'this is plaintext']);
  assert.equal(plainRes.ok, false, 'plaintext context must be rejected onchain');
  console.log('   OK outsider rejected & plaintext rejected onchain');

  console.log('4. Publishing encrypted shared contexts + verifying CAS conflict rejection & raw RPC opacity...');
  const ctx1 = await roamed.putContext({
    slot: 'workspace/overview',
    title: 'Agent Cloud Workspace Overview',
    summary: 'Shared encrypted state across claude, codex, kimi, and agy on Octra devnet',
    tags: ['architecture', 'devnet', 'pinned'],
    agent: 'owner',
    pin: true,
    expectedRev: 0,
    body: [
      '# Octra Private Agent Cloud (Devnet v1)',
      '',
      '- All context slots and handoffs are encrypted client-side using `E2E3:<epoch>:` AES-256-GCM with AAD.',
      '- Slot keys are HMAC-blinded (`slot_tag`) so even slot names stay private onchain.',
      '- Connected agent subscriptions: `claude`, `codex`, `kimi`, `agy`.',
      '- Use CAS revisions (`expected_rev`) so concurrent agents never clobber updates.',
      '- Verification sentinel: `OCTRA-DEVNET-CLOUD-EP1-ALPHA`.'
    ].join('\n')
  });
  assert.equal(ctx1.cid, 1);
  assert.equal(ctx1.rev, 1);

  await assert.rejects(
    () => roamed.putContext({ slot: 'workspace/overview', body: 'conflicting write', expectedRev: 0 }),
    /put_context failed/
  );

  const rawCtx1 = await rpc.viewJson(circleId, 'get_context', ['1']);
  const rawJsonStr = JSON.stringify(rawCtx1);
  assert.ok(rawCtx1.payload.startsWith('E2E3:1:'));
  assert.ok(!rawJsonStr.includes('workspace/overview'), 'slot name leaked onchain!');
  assert.ok(!rawJsonStr.includes('OCTRA-DEVNET-CLOUD-EP1-ALPHA'), 'body leaked onchain!');
  assert.ok(!rawJsonStr.includes('claude'), 'agent name leaked onchain!');
  console.log(`   OK ctx #1 stored (tx=${ctx1.tx_hash.slice(0, 14)}), CAS enforced, raw RPC is 100% opaque ciphertext`);

  console.log('5. Verifying multi-member ECDH wrap, handoff create/claim/lease-lock/note/complete...');
  const peerP256 = await deriveP256FromSeed(peerWallet.private_key);
  const addPeer = await roamed.addMember({
    addr: peerWallet.address,
    role: 0,
    encPubkey: peerP256.pubB64,
    label: 'peer-agent-test'
  });
  assert.equal(addPeer.ok, true);

  const peerClient = await AgentCloudClient.unlock({
    rpcUrl: RPC_URL,
    circleId,
    wallet: peerWallet,
    ownerAddress: ownerWallet.address
  });
  const peerDecCtx = await peerClient.getContext('workspace/overview');
  assert.ok(peerDecCtx.body.includes('OCTRA-DEVNET-CLOUD-EP1-ALPHA'));

  const hf1 = await roamed.createHandoff({
    fromAgent: 'claude',
    toAgent: 'codex',
    title: 'Verify devnet encrypted handoff lease and checkpoint flow',
    summary: 'Claim handoff as peer lane, verify lease lock, append checkpoint, and close cleanly',
    body: 'Validate that encrypted handoffs carry full structured next steps and resist concurrent lease theft.',
    nextSteps: [
      'Claim lease via ECDH peer wallet',
      'Confirm owner cannot steal active lease',
      'Append encrypted checkpoint and complete'
    ],
    refs: ['cli/cloud.js', 'program/src/lib.rs'],
    ctxSlot: 'workspace/overview',
    priority: 'high'
  });
  assert.equal(hf1.hid, 1);

  const cl1 = await peerClient.claimHandoff(1, { lease: 200, agent: 'codex', note: 'Claimed handoff #1 via ECDH envelope' });
  assert.equal(cl1.ok, true);

  await assert.rejects(() => roamed.claimHandoff(1, { lease: 200, agent: 'claude' }), /claim_handoff failed/);

  const note2 = await peerClient.addHandoffNote(1, {
    agent: 'codex',
    body: 'Checkpoint #2: lease lock verified, finalizing handoff'
  });
  assert.equal(note2.seq, 2);
  const done1 = await peerClient.updateHandoffStatus(1, 'done', {
    agent: 'codex',
    summary: 'Verified claim, lease lock, notes, and completion on live devnet'
  });
  assert.equal(done1.status, 'done');

  const hf1Full = await roamed.getHandoff(1, true);
  assert.equal(hf1Full.status, 'done');
  assert.equal(hf1Full.timeline.length, 2);
  assert.ok(hf1Full.result.summary.includes('live devnet'));
  console.log(`   OK handoff #1 lifecycle verified end-to-end (tx=${done1.tx_hash.slice(0, 14)})`);

  console.log('6. Verifying live cryptographic revocation + key_epoch rotation (1 -> 2)...');
  const rot = await roamed.rotateKeyEpoch({ revokeAddr: peerWallet.address, password });
  assert.equal(rot.key_epoch, 2);
  assert.equal(rot.revoked, peerWallet.address);

  const ctx1v2 = await roamed.putContext({
    slot: 'workspace/overview',
    title: 'Agent Cloud Workspace Overview (Epoch 2)',
    summary: 'Post-rotation shared context for claude, codex, kimi, and agy',
    tags: ['architecture', 'devnet', 'pinned', 'epoch-2'],
    agent: 'owner',
    pin: true,
    expectedRev: 1,
    body: [
      '# Octra Private Agent Cloud (Devnet v1 · Key Epoch 2)',
      '',
      '- Live devnet Circle deployed with `#![no_std]` `agent-cloud-wasm/1.0` (19.4 KB).',
      '- Strictly private: all contexts, handoffs, notes, profiles, and metadata are `E2E3:<epoch>:` AES-256-GCM encrypted.',
      '- Slot names are HMAC-blinded onchain (`slot_tag`).',
      '- Cryptographic revocation verified: peer wallet revoked at Epoch 2 cannot decrypt Epoch 2 or write onchain.',
      '- Connected subscriptions: `claude`, `codex`, `kimi`, `agy`.',
      '- Verification sentinel: `OCTRA-DEVNET-CLOUD-EP2-OMEGA`.'
    ].join('\n')
  });
  assert.equal(ctx1v2.rev, 2);

  await assert.rejects(() => peerClient.createHandoff({ title: 'should fail', body: 'revoked' }), /create_handoff failed/);
  await assert.rejects(
    () => AgentCloudClient.unlock({ rpcUrl: RPC_URL, circleId, wallet: peerWallet, ownerAddress: ownerWallet.address }),
    /revoked|no epoch keys|cannot unwrap/i
  );

  const hf2 = await roamed.createHandoff({
    fromAgent: 'owner',
    toAgent: 'any',
    title: 'Cross-agent context verification across claude, codex, kimi, and agy',
    summary: 'Confirm each connected terminal subscription can read the Epoch-2 decrypted workspace overview and handoff queue',
    body: 'Read the `workspace/overview` context and verify you see the Epoch-2 verification sentinel `OCTRA-DEVNET-CLOUD-EP2-OMEGA`.',
    nextSteps: [
      'Verify claude subscription + MCP access',
      'Verify codex subscription + MCP access',
      'Verify kimi subscription + CLI skill access',
      'Verify agy subscription + MCP access'
    ],
    refs: ['cli/cloud.js', 'lib/mcp.js', 'lib/agents.js'],
    ctxSlot: 'workspace/overview',
    priority: 'normal'
  });
  assert.equal(hf2.hid, 2);

  const fresh = await AgentCloudClient.unlock({ rpcUrl: RPC_URL, circleId, password, handle: 'owner' });
  assert.equal(fresh.keyEpoch, 2);
  const decV2 = await fresh.getContext('workspace/overview');
  assert.equal(decV2.rev, 2);
  assert.equal(decV2.key_epoch, 2);
  assert.ok(decV2.body.includes('OCTRA-DEVNET-CLOUD-EP2-OMEGA'));
  const decOldHf = await fresh.getHandoff(1, true);
  assert.equal(decOldHf.key_epoch, 1);
  assert.equal(decOldHf.status, 'done');
  console.log(`   OK rotation (ep=2), revocation lockout, and dual-epoch roaming unlock all verified!`);

  saveLocalConfig({
    rpc_url: RPC_URL,
    circle_id: circleId,
    handle: 'owner',
    owner: ownerWallet.address,
    deployed_at: new Date().toISOString()
  });
  assert.ok(EXPECTED_WASM_VERSION);
  writeAtomic(
    CREDS_PATH,
    JSON.stringify(
      {
        network: rt.chain_id,
        rpc_url: RPC_URL,
        circle_id: circleId,
        handle: 'owner',
        owner_address: ownerWallet.address,
        password,
        note: 'Private local devnet credentials (0600, never commit). Rotate anytime with: octra passwd'
      },
      null,
      2
    ) + '\n',
    { mode: 0o600 }
  );

  const publicRecord = {
    deployed_at: new Date().toISOString(),
    network: rt.chain_id,
    rpc_url: RPC_URL,
    circle_id: circleId,
    owner_address: ownerWallet.address,
    program_version: 'agent-cloud-wasm/1.0',
    wasm_bytes: wasmBytes.length,
    wasm_sha256: wasmSha,
    key_epoch: 2,
    txs: {
      deploy: dep.txs.deploy,
      init: dep.txs.init,
      owner_member_key: dep.txs.member_key,
      register_vault: dep.txs.vault,
      ctx_ep1: ctx1.tx_hash,
      add_peer: addPeer.tx_hash,
      handoff1_create: hf1.tx_hash,
      handoff1_claim: cl1.tx_hash,
      handoff1_note: note2.tx_hash,
      handoff1_done: done1.tx_hash,
      rotate_revoke_peer: rot.tx_hash,
      ctx_ep2: ctx1v2.tx_hash,
      handoff2_create: hf2.tx_hash
    },
    verified: {
      roaming_password_unlock: true,
      wrong_password_rejected: true,
      outsider_write_rejected: true,
      plaintext_write_rejected: true,
      cas_conflict_rejected: true,
      raw_rpc_zero_plaintext_leak: true,
      ecdh_member_unlock: true,
      lease_lock_enforced: true,
      revocation_and_epoch_rotation: true,
      dual_epoch_history_decrypt: true
    }
  };
  fs.writeFileSync(DEPLOY_RECORD, JSON.stringify(publicRecord, null, 2) + '\n', { mode: 0o644 });
  console.log(`\nALL LIVE DEVNET VERIFICATIONS PASSED!`);
  console.log(`Circle ID    : ${circleId}`);
  console.log(`Public record: ${DEPLOY_RECORD}`);
  console.log(`Private creds: ${CREDS_PATH} (chmod 0600)`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
