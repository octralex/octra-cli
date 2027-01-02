import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateWallet, sha256Hex } from '../lib/crypto-kdf.js';
import { AuthError, OctraError, RpcError, ValidationError } from '../lib/errors.js';
import { validateCommand } from '../cli/parse.js';
import { parseIntent } from '../lib/intents-parse.js';
import {
  computeClaimPub,
  computeClaimSecret,
  computeStealthTag,
  decryptStealthAmount,
  ed25519PubToX25519,
  ed25519SeedToX25519Private,
  encryptStealthAmount,
  fetchOctraEncryptedBalance,
  generateEphemeralX25519,
  scanOctraStealthOutputs,
  stealthSharedSecret
} from '../lib/octra-privacy.js';
import {
  assertTxOk,
  executeClaim,
  executeDecrypt,
  executeEncrypt,
  executeKeySwitch,
  executePrivacyAction,
  executeStealth,
  parseProofPolicy,
  preparePrivacyAction,
  PVAC_PROOF_KIND
} from '../lib/octra-privacy-tx.js';
import { handlePvacOp } from '../lib/pvac-worker.js';
import { createNativePvacEngine, PVAC_AES_KAT, shutdownPvacWorkers } from '../lib/pvac-wasm.js';
import { checkFee, octraTxHash, Signer } from '../lib/rpc-signer.js';
import { startSessionServer, sessionCall } from '../lib/session.js';
import { executeTool, MCP_TOOLS } from '../lib/mcp.js';
import { proposalTitle, reviewFields } from '../lib/workspace.js';

const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');

test.after(async () => {
  await shutdownPvacWorkers();
});

test('ed25519PubToX25519 matches derived X25519 public key across 20 random wallets and stealth crypto round-trips', () => {
  for (let i = 0; i < 20; i++) {
    const w = generateWallet();
    const xSk = ed25519SeedToX25519Private(w.private_key);
    const xPubFromSk = crypto
      .createPublicKey(crypto.createPrivateKey({ key: Buffer.concat([PKCS8_X25519, xSk]), format: 'der', type: 'pkcs8' }))
      .export({ format: 'der', type: 'spki' })
      .subarray(-32);
    const xPubFromEd = ed25519PubToX25519(Buffer.from(w.public_key, 'base64'));
    assert.deepEqual(xPubFromEd, xPubFromSk);
    const { xSk32: ephSk, xPub32: ephPub } = generateEphemeralX25519();
    const sSend = stealthSharedSecret(ephSk, xPubFromEd);
    const sRecv = stealthSharedSecret(xSk, ephPub);
    assert.deepEqual(sSend, sRecv);
    const blind = crypto.randomBytes(32);
    const enc = encryptStealthAmount(sSend, 1234567n, blind);
    const dec = decryptStealthAmount(sRecv, enc);
    assert.equal(dec.amount_raw, '1234567');
    assert.equal(dec.amount, '1.234567');
    assert.equal(dec.blinding_hex, blind.toString('hex'));
    assert.equal(computeStealthTag(sSend), computeStealthTag(sRecv));
    assert.deepEqual(computeClaimSecret(sSend), computeClaimSecret(sRecv));
    assert.equal(computeClaimPub(computeClaimSecret(sSend), w.address).length, 32);
    xSk.fill(0);
    ephSk.fill(0);
  }
});

test('dist/pvac.wasm verifies AES KAT, deterministic keygen, encrypt/decrypt/ct_sub, Pedersen commit, and auto-decrypts balance', async () => {
  const engine = createNativePvacEngine();
  const w = generateWallet();
  assert.equal((await engine.kat()).kat, PVAC_AES_KAT);
  const k1 = await engine.derivePubkey(w.private_key);
  const k2 = await engine.derivePubkey(w.private_key);
  assert.equal(k1.pubkey_b64, k2.pubkey_b64);
  assert.equal(k1.key_hash_hex, k2.key_hash_hex);
  assert.ok(Buffer.from(k1.pubkey_b64, 'base64').length > 2000000);
  const insp = await engine.inspectKey(w.private_key, k1.pubkey_b64);
  assert.equal(insp.current, true);
  assert.equal(insp.compatible, true);

  const cBal = await engine.encryptCipher({ privB64: w.private_key, amountRaw: '2500000', seedHex: '11'.repeat(32) });
  const cDelta = await engine.encryptCipher({ privB64: w.private_key, amountRaw: '1000000', seedHex: '22'.repeat(32) });
  assert.ok(cBal.cipher_str.startsWith('hfhe_v1|'));
  assert.equal(Buffer.from(cBal.commit_ct_b64, 'base64').length, 32);
  const cRem = await engine.subtractCipher({
    privB64: w.private_key,
    currentCipher: cBal.cipher_str,
    deltaCipher: cDelta.cipher_str
  });
  const decBal = await engine.decryptBalance(w.private_key, cBal.cipher_str);
  const decRem = await engine.decryptBalance(w.private_key, cRem.cipher_str);
  assert.equal(decBal.ok, true);
  assert.equal(decBal.raw, '2500000');
  assert.equal(decRem.ok, true);
  assert.equal(decRem.raw, '1500000');

  const pc = await engine.pedersenCommit('1000000', '33'.repeat(32));
  assert.equal(Buffer.from(pc.commitment_b64, 'base64').length, 32);

  const fakeRpc = {
    async call(method) {
      if (method === 'octra_encryptedBalance') return { result: { cipher: cBal.cipher_str, has_pvac_pubkey: true } };
      if (method === 'octra_pvacPubkey') return { result: { address: w.address, pvac_pubkey: k1.pubkey_b64 } };
      return { error: { message: 'unexpected ' + method } };
    }
  };
  const autoBal = await fetchOctraEncryptedBalance({
    rpc: fakeRpc,
    address: w.address,
    privateKeyB64: w.private_key,
    publicKeyB64: w.public_key
  });
  assert.equal(autoBal.ok, true);
  assert.equal(autoBal.status, 'decrypted');
  assert.equal(autoBal.encrypted_balance, '2.5');
  assert.equal(autoBal.encrypted_balance_raw, '2500000');
  assert.equal(autoBal.source, 'pvac_wasm');
});

test('privacy intents parse encrypt, decrypt, stealth, claim, key_switch and reject zero-width tricks', () => {
  assert.deepEqual(parseIntent('encrypt 1 oct'), { action: 'privacy', op: 'encrypt', amount: '1', reason: 'encrypt 1 oct' });
  assert.deepEqual(parseIntent('please shield .5 oct'), {
    action: 'privacy',
    op: 'encrypt',
    amount: '0.5',
    reason: 'please shield .5 oct'
  });
  assert.deepEqual(parseIntent('decrypt 2.25'), { action: 'privacy', op: 'decrypt', amount: '2.25', reason: 'decrypt 2.25' });
  const target = generateWallet().address;
  const st1 = parseIntent(`stealth 1.5 oct to ${target}`);
  assert.equal(st1.action, 'privacy');
  assert.equal(st1.op, 'stealth');
  assert.equal(st1.amount, '1.5');
  assert.equal(st1.to, target);
  const st2 = parseIntent('send 3 oct privately to alice');
  assert.equal(st2.op, 'stealth');
  assert.equal(st2.to, 'alice');
  assert.equal(parseIntent('claim stealth').op, 'claim');
  assert.equal(parseIntent('claim #42').output_id, 42);
  assert.equal(parseIntent('register pvac key').op, 'key_switch');
  assert.equal(parseIntent('pvac refresh').refresh, true);
  assert.throws(() => parseIntent('claim handoff #3'), ValidationError);
  assert.throws(() => parseIntent(`stealth 1\u200b oct to ${target}`), ValidationError);
  assert.equal(parseProofPolicy({ proof_math: 'wide', proof_key: true }), 3);
  assert.equal(parseProofPolicy({ proof_math: 'prior', proof_key: false }), 0);
  assert.equal(checkFee('encrypt', '300000'), '300000');
  assert.equal(checkFee('stealth', '302000'), '302000');
  assert.throws(() => checkFee('encrypt', '400000'), ValidationError);
});

function makeMockPrivacyRpc(sender, recipient, state, { network = 'mainnet' } = {}) {
  const submitted = [];
  const isMainnet = network === 'mainnet';
  const chainId = isMainnet ? 'octra-mainnet' : 'octra-devnet-9871-cluster';
  const rpc = {
    network,
    async runtimeVersion() {
      return { chain_id: chainId, tx_signing: { mode: 'opening', domain: chainId } };
    },
    async resolveFee(op) {
      return op === 'stealth' ? '5375' : '3375';
    },
    async call(method, params) {
      if (method === 'octra_balance')
        return { result: { balance: state.pubBal, nonce: state.nonce, pending_nonce: state.nonce } };
      if (method === 'octra_pvacMigrationStatus')
        return {
          result: {
            address: params[0],
            proof_math: state.proofMath || 'wide',
            proof_key: state.proofKey ?? true,
            wallet_entry: isMainnet && !state.remotePubkey ? { chain_id: 'octra-mainnet', domain: 'octra-mainnet' } : null,
            key_switch_admitted: isMainnet ? false : true
          }
        };
      if (method === 'octra_pvacStatus')
        return state.firstOutput ? { result: { payment_rules: { first_output: String(state.firstOutput) } } } : { result: {} };
      if (method === 'octra_pvacPubkey') return { result: { address: params[0], pvac_pubkey: state.remotePubkey || null } };
      if (method === 'octra_publicKey') {
        const pk = params[0] === recipient.address ? recipient.public_key : sender.public_key;
        return { result: { address: params[0], public_key: pk } };
      }
      if (method === 'octra_encryptedBalance')
        return { result: { cipher: state.cipher || '0', has_pvac_pubkey: Boolean(state.remotePubkey) } };
      if (method === 'octra_stealthOutputsPage') return { result: { outputs: state.stealthOutputs || [], has_more: false } };
      if (method === 'octra_submit') {
        const tx = params[0];
        const hash = octraTxHash(tx);
        submitted.push({ hash, tx, data: tx.encrypted_data ? JSON.parse(tx.encrypted_data) : null });
        state.nonce = Math.max(state.nonce, tx.nonce);
        if (tx.op_type === 'key_switch') state.remotePubkey = JSON.parse(tx.encrypted_data).new_pubkey;
        if (tx.op_type === 'encrypt') state.cipher = JSON.parse(tx.encrypted_data).cipher;
        return { result: { tx_hash: hash } };
      }
      if (method === 'octra_transaction') return { result: { status: 'confirmed', epoch: 500 } };
      return { error: { code: -32601, message: 'unknown ' + method } };
    }
  };
  return { rpc, submitted };
}

function makeStubEngine(pubkeyB64 = Buffer.alloc(64, 0xaa).toString('base64')) {
  const keyHashHex = sha256Hex(Buffer.from(pubkeyB64, 'base64'));
  return {
    name: 'stub_pvac',
    async kat() {
      return { kat: PVAC_AES_KAT };
    },
    async derivePubkey() {
      return { pubkey_b64: pubkeyB64, key_hash_hex: keyHashHex };
    },
    async inspectKey(_p, remote) {
      return { current: remote === pubkeyB64, compatible: remote === pubkeyB64 };
    },
    async decryptBalance(_p, cipher) {
      const m = /raw:(\d+):layers:(\d+)/.exec(String(cipher));
      return { ok: true, raw: m ? m[1] : '5000000', base_layers: m ? Number(m[2]) : 1, has_key_proof: true };
    },
    async pedersenCommit(amountRaw, blindHex) {
      return { commitment_b64: crypto.createHash('sha256').update(`${amountRaw}:${blindHex}`).digest('base64') };
    },
    async encryptCipher({ amountRaw }) {
      return {
        cipher_str: `hfhe_v1|raw:${amountRaw}:layers:1`,
        commit_ct_b64: crypto.createHash('sha256').update(`ct:${amountRaw}`).digest('base64')
      };
    },
    async subtractCipher({ currentCipher, deltaCipher }) {
      const cur = BigInt(/raw:(\d+)/.exec(currentCipher)?.[1] || '5000000');
      const del = BigInt(/raw:(\d+)/.exec(deltaCipher)?.[1] || '0');
      return { cipher_str: `hfhe_v1|raw:${cur - del}:layers:2`, base_layers: 2 };
    },
    async proveAmount(req) {
      const { commitment_b64 } = await this.pedersenCommit(req.amountRaw, req.blindingHex);
      const prefix = req.kind === PVAC_PROOF_KIND.RANGE ? 'rp_v1|' : 'zkzp_v2|';
      return {
        proof_str: prefix + Buffer.from(`proof:${req.kind}:${req.rule}:${req.amountRaw}`).toString('base64'),
        commitment_b64,
        verified: true
      };
    },
    async proveMany(tasks) {
      return Promise.all(tasks.map(t => this.proveAmount(t)));
    }
  };
}

test('all 5 PVAC operations produce exact webcli wire payloads and enforce proof-policy and layer invariants', async () => {
  const [sender, recipient] = [generateWallet(), generateWallet()];
  const engine = makeStubEngine();
  const state = { pubBal: '10', nonce: 1, cipher: '0', remotePubkey: null, stealthOutputs: [] };
  const { rpc, submitted } = makeMockPrivacyRpc(sender, recipient, state);
  const signer = new Signer(rpc, sender);

  const encRes = await executeEncrypt({ rpc, signer, pvacEngine: engine, amount: '3' });
  assert.equal(encRes.ok, true);
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0].tx.op_type, 'key_switch');
  assert.equal(submitted[0].tx.message, 'wallet_entry');
  assert.deepEqual(Object.keys(submitted[0].data).sort(), ['aes_kat', 'new_pubkey', 'owner_cipher', 'owner_proof']);
  assert.equal(submitted[0].data.aes_kat, PVAC_AES_KAT);
  assert.ok(submitted[0].data.owner_cipher.startsWith('hfhe_v1|'));
  assert.ok(submitted[0].data.owner_proof.startsWith('zkzp_v2|'));
  assert.equal(submitted[1].tx.op_type, 'encrypt');
  assert.equal(submitted[1].tx.amount, '3000000');
  assert.ok(submitted[1].data.cipher.startsWith('hfhe_v1|'));
  assert.ok(submitted[1].data.zero_proof.startsWith('zkzp_v2|'));
  assert.equal(Buffer.from(submitted[1].data.blinding, 'base64').length, 32);
  assert.equal(encRes.key_switch_tx, submitted[0].hash);

  const decRes = await executeDecrypt({ rpc, signer, pvacEngine: engine, amount: '1' });
  assert.equal(decRes.ok, true);
  const decTx = submitted.at(-1);
  assert.equal(decTx.tx.op_type, 'decrypt');
  assert.equal(decTx.tx.amount, '1000000');
  assert.ok(decTx.data.zero_proof.startsWith('zkzp_v2|'));
  assert.ok(decTx.data.range_proof_balance.startsWith('rp_v1|'));

  const stRes = await executeStealth({ rpc, signer, pvacEngine: engine, to: recipient.address, amount: '1.5' });
  assert.equal(stRes.ok, true);
  const stTx = submitted.at(-1);
  assert.equal(stTx.tx.op_type, 'stealth');
  assert.equal(stTx.tx.to_, 'stealth');
  assert.equal(stTx.tx.amount, '0');
  assert.equal(stTx.data.version, 5);
  assert.ok(stTx.data.range_proof_delta.startsWith('rp_v1|'));
  assert.ok(stTx.data.range_proof_balance.startsWith('rp_v1|'));
  assert.ok(stTx.data.send_zero_proof.startsWith('zkzp_v2|'));

  const rxState = {
    pubBal: '1',
    nonce: 0,
    cipher: '0',
    remotePubkey: null,
    stealthOutputs: [
      {
        id: 9,
        claimed: 0,
        eph_pub: stTx.data.eph_pub,
        stealth_tag: stTx.data.stealth_tag,
        enc_amount: stTx.data.enc_amount,
        amount_commitment: stTx.data.amount_commitment,
        sender_addr: sender.address,
        tx_hash: stTx.hash,
        epoch_id: 500
      }
    ]
  };
  const { rpc: rxRpc, submitted: rxSub } = makeMockPrivacyRpc(recipient, sender, rxState);
  const rxSigner = new Signer(rxRpc, recipient);
  const scanned = await scanOctraStealthOutputs({ rpc: rxRpc, privateKeyB64: recipient.private_key });
  assert.equal(scanned.claimable.length, 1);
  assert.equal(scanned.claimable[0].amount, '1.5');
  const clRes = await executeClaim({ rpc: rxRpc, signer: rxSigner, pvacEngine: engine });
  assert.equal(clRes.claimed.length, 1);
  const clTx = rxSub.at(-1);
  assert.equal(clTx.tx.op_type, 'claim');
  assert.equal(clTx.data.version, 5);
  assert.equal(clTx.data.output_id, 9);
  assert.equal(clTx.data.claim_secret.length, 64);
  assert.ok(clTx.data.zero_proof.startsWith('zkzp_v2|'));

  state.cipher = 'hfhe_v1|raw:2000000:layers:4';
  const ksRefresh = await executeKeySwitch({ rpc, signer, pvacEngine: engine, refresh: true });
  assert.equal(ksRefresh.refreshed, true);
  const ksTx = submitted.at(-1);
  assert.equal(ksTx.tx.message, 'wallet_renewal');
  assert.deepEqual(Object.keys(ksTx.data).sort(), [
    'aes_kat',
    'amount_commitment',
    'new_cipher',
    'new_pubkey',
    'new_zero_proof',
    'old_zero_proof',
    'owner_cipher',
    'owner_proof',
    'source_cipher_hash'
  ]);
  assert.ok(ksTx.data.old_zero_proof.startsWith('zkzp_v2|'));
  assert.ok(ksTx.data.new_zero_proof.startsWith('zkzp_v2|'));
  assert.equal(ksTx.data.source_cipher_hash, sha256Hex('hfhe_v1|raw:2000000:layers:4'));

  let flips = 0;
  const flipRpc = {
    ...rpc,
    async call(m, p) {
      if (m === 'octra_pvacMigrationStatus') {
        flips++;
        return { result: { address: p[0], proof_math: flips > 1 ? 'prior' : 'wide', proof_key: true } };
      }
      return rpc.call(m, p);
    }
  };
  await assert.rejects(
    executeEncrypt({ rpc: flipRpc, signer: new Signer(flipRpc, sender), pvacEngine: engine, amount: '1' }),
    err => err instanceof RpcError && /proof policy changed/i.test(err.message)
  );
});

test('MCP cloud_intent queues privacy proposal for owner approval, blocks agent self-approval, and executes on owner approval', async t => {
  assert.equal(MCP_TOOLS.length, 24);
  const [sender, recipient] = [generateWallet(), generateWallet()];
  const engine = makeStubEngine();
  const state = { pubBal: '10', nonce: 1, cipher: '0', remotePubkey: null, stealthOutputs: [] };
  const { rpc, submitted } = makeMockPrivacyRpc(sender, recipient, state);
  const signer = new Signer(rpc, sender);
  const circleId = 'oct' + '2'.repeat(44);
  const mockClient = {
    circleId,
    rpcUrl: 'https://octra.network',
    network: 'mainnet',
    handle: 'alex',
    keyEpoch: 1,
    rpc,
    signer,
    primaryOctraWalletMeta: () => ({ name: 'octra', chain: 'octra', address: sender.address, is_primary: true }),
    resolveRecipientAddress: async addr => ({ address: addr, resolved_from: 'address' }),
    preparePrivacyAction: opts => preparePrivacyAction({ client: mockClient, pvacEngine: engine, ...opts }),
    executePrivacyAction: (prepared, opts) =>
      executeEncrypt({ rpc, signer, pvacEngine: engine, amount: prepared.amount, onSigned: opts?.onSigned })
  };
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-pvac-mcp-'));
  const sockPath = path.join(sockDir, 's.sock');
  const srv = await startSessionServer(mockClient, { sockPath, ttlSec: 60 });
  t.after(async () => {
    await srv.close();
    fs.rmSync(sockDir, { recursive: true, force: true });
  });

  const queued = await executeTool('cloud_intent', { intent: 'encrypt 1.5 oct', agent: 'claude' }, { sockPath });
  assert.equal(queued.ok, true);
  assert.equal(queued.requires_approval, true);
  assert.equal(queued.result.status, 'pending_owner_approval');
  assert.equal(queued.result.kind, 'privacy');
  assert.equal(queued.result.op, 'encrypt');
  const pid = queued.result.proposal_id;

  const list = await executeTool('cloud_wallet_proposals', { status: 'pending' }, { sockPath });
  assert.equal(list.proposals.length, 1);
  assert.equal(proposalTitle(list.proposals[0]), 'encrypt 1.5 OCT');
  const rows = Object.fromEntries(reviewFields(list.proposals[0]));
  assert.equal(rows.operation, 'encrypt');
  assert.equal(rows.amount, '1.5 OCT');
  assert.equal(rows['encrypted balance'], 'owner_only');
  assert.equal(rows['PVAC key'], 'checked on owner review');

  await assert.rejects(
    sessionCall('wallet_approve', { id: pid, callerScope: 'cloud' }, sockPath),
    err => err instanceof AuthError
  );
  await assert.rejects(
    sessionCall('privacy_exec', { op: 'encrypt', amount: '1', callerScope: 'cloud' }, sockPath),
    err => err instanceof AuthError
  );

  const approved = await sessionCall('wallet_approve', { id: pid, owner_token: srv.ownerToken }, sockPath);
  assert.equal(approved.ok, true);
  assert.equal(approved.proposal.status, 'executed');
  assert.equal(approved.proposal.result.op, 'encrypt');
  assert.equal(submitted.length, 2);
});

test('PVAC audit regressions: owner_only privacy redaction, queue cap, serialization, abort, multi-tx attribution, CLI/intent validation, and WASM wipe', async t => {
  assert.equal(parseIntent('send 1 stealth to alice').op, 'stealth');
  assert.equal(parseIntent('send 1 privately to alice').op, 'stealth');
  assert.deepEqual(parseIntent('refresh pvac'), { action: 'privacy', op: 'key_switch', refresh: true, reason: 'refresh pvac' });
  assert.equal(parseIntent('refresh pvac key').refresh, true);
  assert.equal(parseIntent('upgrade pvac').op, 'key_switch');
  assert.equal(parseIntent('pvac refresh').refresh, true);
  assert.throws(() => parseIntent('claim stealth #0'), ValidationError);
  assert.throws(() => validateCommand({ pos: ['claim'], opts: { id: 'abc', yes: true } }), ValidationError);
  assert.throws(() => validateCommand({ pos: ['claim', '#0'], opts: { yes: true } }), ValidationError);
  if (!process.stdin.isTTY) {
    assert.throws(() => validateCommand({ pos: ['encrypt', '1'], opts: {} }), AuthError);
    assert.throws(() => validateCommand({ pos: ['claim', '5'], opts: {} }), AuthError);
  }

  const refreshProposal = {
    kind: 'privacy',
    wallet: 'octra',
    chain: 'octra',
    address: 'oct' + '1'.repeat(44),
    prepared: { op: 'key_switch', refresh: true, from_epoch: 12 }
  };
  assert.equal(proposalTitle(refreshProposal), 'refresh PVAC balance');
  const rFields = Object.fromEntries(reviewFields(refreshProposal));
  assert.match(rFields.refresh, /re-encrypt/);
  assert.equal(rFields['from epoch'], '12');

  const [sender, recipient] = [generateWallet(), generateWallet()];
  const engine = makeStubEngine();
  let encReads = 0;
  let submitMode = 'ok';
  let slowApproveRelease = null;
  const state = { pubBal: '10', nonce: 1, cipher: '0', remotePubkey: null, stealthOutputs: [] };
  const baseMock = makeMockPrivacyRpc(sender, recipient, state);
  const rpc = {
    ...baseMock.rpc,
    async call(method, params) {
      if (method === 'octra_encryptedBalance') encReads++;
      if (method === 'octra_submit' && submitMode === 'drop') throw new Error('socket hang up');
      if (method === 'octra_transaction' && submitMode === 'reject_onchain')
        return { result: { status: 'rejected', error: 'bad proof' } };
      return baseMock.rpc.call(method, params);
    }
  };
  const signer = new Signer(rpc, sender);
  const circleId = 'oct' + '3'.repeat(44);
  let prepareCalls = 0;
  const mockClient = {
    circleId,
    rpcUrl: 'https://octra.network',
    network: 'mainnet',
    handle: 'alex',
    keyEpoch: 1,
    rpc,
    signer,
    primaryOctraWalletMeta: () => ({ name: 'octra', chain: 'octra', address: sender.address, is_primary: true }),
    resolveRecipientAddress: async addr => ({ address: addr, resolved_from: 'address' }),
    preparePrivacyAction: opts => {
      prepareCalls++;
      return preparePrivacyAction({ client: mockClient, pvacEngine: engine, ...opts });
    },
    executePrivacyAction: async (prepared, opts) => {
      if (slowApproveRelease) await slowApproveRelease;
      return executePrivacyAction({ rpc, signer, prepared, pvacEngine: engine, onSigned: opts?.onSigned, signal: opts?.signal });
    }
  };

  await assert.rejects(
    preparePrivacyAction({ client: mockClient, pvacEngine: engine, op: 'encrypt', amount: '1', to: recipient.address }),
    ValidationError
  );
  const mismatchRpc = {
    ...rpc,
    async runtimeVersion() {
      return { chain_id: 'octra-devnet-9871-cluster', tx_signing: { mode: 'opening', domain: 'octra-devnet-9871-cluster' } };
    }
  };
  await assert.rejects(
    executePrivacyAction({
      rpc: mismatchRpc,
      signer: new Signer(mismatchRpc, sender),
      prepared: { op: 'encrypt', amount: '1' },
      pvacEngine: engine
    }),
    /does not match/i
  );

  const ac = new AbortController();
  const abortEngine = {
    ...engine,
    async proveAmount(args, opts) {
      ac.abort();
      if (opts?.signal?.aborted) throw new OctraError('ERR_CANCELLED', 'cancelled');
      return engine.proveAmount(args);
    }
  };
  state.remotePubkey = (await engine.derivePubkey(sender.private_key)).pubkey_b64;
  await assert.rejects(
    executeEncrypt({ rpc, signer, pvacEngine: abortEngine, amount: '1', signal: ac.signal }),
    err => err?.code === 'ERR_CANCELLED'
  );
  assert.equal(baseMock.submitted.length, 0);

  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-pvac-audit-'));
  const sockPath = path.join(sockDir, 's.sock');
  const srv = await startSessionServer(mockClient, { sockPath, ttlSec: 60 });
  t.after(async () => {
    await srv.close();
    fs.rmSync(sockDir, { recursive: true, force: true });
  });

  encReads = 0;
  const q1 = await executeTool('cloud_intent', { intent: 'encrypt 1 oct', agent: 'claude' }, { sockPath });
  assert.equal(encReads, 0);
  const listAgent = await executeTool('cloud_wallet_proposals', { status: 'pending' }, { sockPath });
  assert.equal(listAgent.proposals[0].prepared.encrypted_balance, 'owner_only');

  submitMode = 'drop';
  await assert.rejects(
    sessionCall('wallet_approve', { id: q1.result.proposal_id, owner_token: srv.ownerToken }, sockPath),
    err => err instanceof RpcError && Boolean(err.tx_hash) && err.message.includes(err.tx_hash) && err.state === 'unknown'
  );
  const afterDrop = await sessionCall('wallet_proposals', { status: 'unknown', owner_token: srv.ownerToken }, sockPath);
  assert.equal(afterDrop.proposals.length, 1);
  assert.equal(afterDrop.proposals[0].status, 'unknown');

  submitMode = 'reject_onchain';
  const q2 = await executeTool('cloud_intent', { intent: 'encrypt 1 oct', agent: 'claude' }, { sockPath });
  await assert.rejects(
    sessionCall('wallet_approve', { id: q2.result.proposal_id, owner_token: srv.ownerToken }, sockPath),
    err => err instanceof RpcError && err.state === 'failed'
  );
  const afterReject = await sessionCall('wallet_proposals', { status: 'failed', owner_token: srv.ownerToken }, sockPath);
  assert.equal(
    afterReject.proposals.some(p => p.id === q2.result.proposal_id),
    true
  );

  submitMode = 'ok';
  state.remotePubkey = null;
  state.cipher = '0';
  state.proofMath = 'wide';
  let flipCount = 0;
  const origCall = rpc.call;
  rpc.call = async (method, params) => {
    if (method === 'octra_pvacMigrationStatus' && ++flipCount >= 4)
      return { result: { address: params[0], proof_math: 'prior', proof_key: true } };
    return origCall(method, params);
  };
  const q3 = await executeTool('cloud_intent', { intent: 'encrypt 1 oct', agent: 'claude' }, { sockPath });
  await assert.rejects(
    sessionCall('wallet_approve', { id: q3.result.proposal_id, owner_token: srv.ownerToken }, sockPath),
    err => err instanceof RpcError && !err.tx_hash && /proof policy changed/i.test(err.message)
  );
  const afterFlip = await sessionCall('wallet_proposals', { status: 'failed', owner_token: srv.ownerToken }, sockPath);
  const p3 = afterFlip.proposals.find(p => p.id === q3.result.proposal_id);
  assert.equal(p3.status, 'failed');
  assert.ok(p3.result?.key_switch_tx);
  assert.equal(p3.result?.tx_hash, undefined);
  rpc.call = origCall;

  let releaseSlow;
  slowApproveRelease = new Promise(resolve => (releaseSlow = resolve));
  const q4 = await executeTool('cloud_intent', { intent: 'encrypt 1 oct', agent: 'claude' }, { sockPath });
  const q5 = await executeTool('cloud_intent', { intent: 'encrypt 1 oct', agent: 'claude' }, { sockPath });
  const inFlight = sessionCall('wallet_approve', { id: q4.result.proposal_id, owner_token: srv.ownerToken }, sockPath);
  await new Promise(r => setTimeout(r, 25));
  await assert.rejects(
    sessionCall('wallet_approve', { id: q5.result.proposal_id, owner_token: srv.ownerToken }, sockPath),
    err => err instanceof ValidationError && /already running/i.test(err.message)
  );
  const sigAbort = new AbortController();
  const abortCall = sessionCall(
    'privacy_exec',
    { op: 'key_switch', owner_token: srv.ownerToken },
    sockPath,
    60000,
    null,
    sigAbort.signal
  );
  sigAbort.abort();
  await assert.rejects(abortCall, err => err?.code === 'ERR_CANCELLED');
  releaseSlow();
  slowApproveRelease = null;
  await inFlight;

  for (let i = 0; i < 63; i++) await executeTool('cloud_intent', { intent: 'encrypt 1 oct', agent: 'claude' }, { sockPath });
  const beforeCap = prepareCalls;
  await assert.rejects(
    executeTool('cloud_intent', { intent: 'encrypt 1 oct', agent: 'claude' }, { sockPath }),
    err => err instanceof ValidationError && /too many pending/i.test(err.message)
  );
  assert.equal(prepareCalls, beforeCap);

  assert.equal(handlePvacOp('kat').kat, PVAC_AES_KAT);
  assert.equal(handlePvacOp('wipe').wiped, true);
  assert.equal(handlePvacOp('kat').kat, PVAC_AES_KAT);
  assert.equal(handlePvacOp('wipe').wiped, true);
});

test('real dist/pvac.wasm worker pool proves PVAC_AMOUNT and PVAC_RANGE in parallel and passes self-verification', async () => {
  const engine = createNativePvacEngine();
  const w = generateWallet();
  const cBal = await engine.encryptCipher({ privB64: w.private_key, amountRaw: '2000000', seedHex: '55'.repeat(32) });
  const cDel = await engine.encryptCipher({ privB64: w.private_key, amountRaw: '1000000', seedHex: '66'.repeat(32) });
  const cRem = await engine.subtractCipher({
    privB64: w.private_key,
    currentCipher: cBal.cipher_str,
    deltaCipher: cDel.cipher_str
  });
  const [zp, rp] = await engine.proveMany([
    {
      privB64: w.private_key,
      cipher: cDel.cipher_str,
      amountRaw: '1000000',
      blindingHex: '77'.repeat(32),
      kind: PVAC_PROOF_KIND.AMOUNT,
      rule: 3,
      selfCheck: true
    },
    {
      privB64: w.private_key,
      cipher: cRem.cipher_str,
      amountRaw: '1000000',
      blindingHex: '88'.repeat(32),
      kind: PVAC_PROOF_KIND.RANGE,
      rule: 3,
      selfCheck: true
    }
  ]);
  assert.equal(zp.verified, true);
  assert.ok(zp.proof_str.startsWith('zkzp_v2|'));
  assert.equal(rp.verified, true);
  assert.ok(rp.proof_str.startsWith('rp_v1|'));
});

test('mainnet PVAC live fixes: duplicate wallet_entry guard, devnet key_switch message, stealth null cursor + first_output floor, and assertTxOk error.data', async () => {
  const [sender, recipient] = [generateWallet(), generateWallet()];
  const engine = makeStubEngine();

  const mainState = { pubBal: '10', nonce: 1, cipher: '0', remotePubkey: null, stealthOutputs: [] };
  const { rpc: mainRpc, submitted: mainSub } = makeMockPrivacyRpc(sender, recipient, mainState, { network: 'mainnet' });
  const mainSigner = new Signer(mainRpc, sender);
  await executeKeySwitch({ rpc: mainRpc, signer: mainSigner, pvacEngine: engine });
  assert.equal(mainSub.length, 1);
  assert.equal(mainSub[0].tx.message, 'wallet_entry');
  assert.deepEqual(Object.keys(mainSub[0].data).sort(), ['aes_kat', 'new_pubkey', 'owner_cipher', 'owner_proof']);
  await assert.rejects(
    executeKeySwitch({ rpc: mainRpc, signer: mainSigner, pvacEngine: engine }),
    /already registered and current/i
  );
  assert.equal(mainSub.length, 1, 'duplicate wallet_entry must be rejected before submit');

  const devState = { pubBal: '10', nonce: 1, cipher: '0', remotePubkey: null, stealthOutputs: [] };
  const { rpc: devRpc, submitted: devSub } = makeMockPrivacyRpc(sender, recipient, devState, { network: 'devnet' });
  const devSigner = new Signer(devRpc, sender);
  await executeKeySwitch({ rpc: devRpc, signer: devSigner, pvacEngine: engine });
  assert.ok(devSub[0].tx.message.startsWith('encryption key switch | new_key:'));
  devState.cipher = 'hfhe_v1|raw:2000000:layers:4';
  await executeKeySwitch({ rpc: devRpc, signer: devSigner, pvacEngine: engine, refresh: true });
  assert.ok(devSub[1].tx.message.startsWith('encryption key switch | new_key:'));

  const seenCursors = [];
  const recvXPub = ed25519PubToX25519(Buffer.from(recipient.public_key, 'base64'));
  const makeStealthOut = (id, amountRaw) => {
    const { xSk32, xPub32 } = generateEphemeralX25519();
    const shared = stealthSharedSecret(xSk32, recvXPub);
    const blind = crypto.randomBytes(32);
    const out = {
      id,
      claimed: 0,
      eph_pub: xPub32.toString('base64'),
      stealth_tag: computeStealthTag(shared),
      enc_amount: encryptStealthAmount(shared, amountRaw, blind),
      amount_commitment: crypto
        .createHash('sha256')
        .update(`${amountRaw}:${blind.toString('hex')}`)
        .digest('base64'),
      sender_addr: sender.address,
      tx_hash: String(id).padStart(64, 'a'),
      epoch_id: 600
    };
    xSk32.fill(0);
    shared.fill(0);
    return out;
  };
  const outNew = makeStealthOut(466, 1000000n);
  const outOld = makeStealthOut(460, 1000000n);
  const pagedRpc = {
    async call(method, params) {
      if (method === 'octra_stealthOutputsPage') {
        seenCursors.push(params[1]);
        if (params[1] === null) return { result: { outputs: [outNew], has_more: true, next_before_id: 466 } };
        if (params[1] === 466) return { result: { outputs: [outOld], has_more: false, next_before_id: null } };
      }
      return { error: { code: -32601, message: 'unknown ' + method } };
    }
  };
  const scanned = await scanOctraStealthOutputs({ rpc: pagedRpc, privateKeyB64: recipient.private_key });
  assert.deepEqual(seenCursors, [null, 466], 'page 1 must pass null cursor and page 2 must pass positive integer cursor');
  assert.deepEqual(
    scanned.claimable.map(o => o.id),
    [466, 460]
  );

  const floorState = {
    pubBal: '5',
    nonce: 0,
    cipher: '0',
    remotePubkey: null,
    firstOutput: 463,
    stealthOutputs: [outNew, outOld]
  };
  const { rpc: floorRpc, submitted: floorSub } = makeMockPrivacyRpc(recipient, sender, floorState, { network: 'mainnet' });
  const floorRes = await executeClaim({ rpc: floorRpc, signer: new Signer(floorRpc, recipient), pvacEngine: engine });
  assert.deepEqual(
    floorRes.claimed.map(c => c.id),
    [466],
    'executeClaim must skip pre-opening outputs below payment_rules.first_output'
  );
  assert.equal(floorSub.filter(s => s.tx.op_type === 'claim').length, 1);

  assert.throws(
    () =>
      assertTxOk(
        { ok: false, state: 'failed', error: { code: 105, message: 'malformed transaction', data: 'bad wallet_entry message' } },
        'key_switch'
      ),
    err => err instanceof RpcError && err.message.includes('malformed transaction (bad wallet_entry message)')
  );
  assert.throws(
    () =>
      assertTxOk(
        { ok: false, state: 'failed', error: { code: 105, message: 'malformed transaction', data: { field: 'owner_proof' } } },
        'key_switch'
      ),
    err => err instanceof RpcError && err.message.includes('malformed transaction ({"field":"owner_proof"})')
  );
  assert.throws(
    () => assertTxOk({ ok: false, state: 'failed', error: { code: 105, message: 'malformed transaction' } }, 'key_switch'),
    err => err instanceof RpcError && err.message === 'key_switch failed: malformed transaction'
  );
});
