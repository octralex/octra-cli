#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { mockPinnedHttp, PUBLIC_DNS } from './mock-http.js';
import { evmAddressFromPriv, offchainMessage, parseSolanaSecret, signSolanaMessage } from '../lib/chains.js';
import { AgentCloudClient, isChatSyncSlot, isHiddenAgentReadSlot, isReservedSystemSlot, LOCAL_ONLY_TAG } from '../lib/client.js';
import { runResourceCompute, verifyResourceComputeFinished } from '../lib/compute.js';
import {
  computeSecretTag,
  createVaultV2,
  decryptJsonE2E3,
  derivePasswordKek,
  deriveP256FromSeed,
  deriveSecretSubkey,
  encryptJsonE2E3,
  inspectWrapKdf,
  openVaultV2,
  padJsonPlaintext,
  generateEpochBundle,
  generateWallet,
  ownerVaultKey,
  recordAad,
  unwrapEpochForMember,
  unwrapEpochWithPassword,
  wrapEpochForMember,
  wrapEpochWithPassword
} from '../lib/crypto.js';
import { syncDocsFromCircle, syncDocsFromHttp } from '../lib/docs-sync.js';
import { gitWorkspace, preflightPackBuffer } from '../lib/git-checkout.js';
import { executeIntent } from '../lib/intents.js';
import { runLocalModelTurn } from '../lib/local-model.js';
import { executeTool, MCP_TOOLS } from '../lib/mcp.js';
import { addSecretEnvironment, childEnvironment } from '../lib/process-env.js';
import { savePasswordToKeychain } from '../lib/recovery.js';
import { buildCloudRoutineGuide, formatCrontabLine, parseRoutinesDoc } from '../lib/routines.js';
import { assertSafeRpcEndpoint, checkFee, checkSigningNetwork, Rpc, Signer } from '../lib/rpc.js';
import { sessionCall, startSessionServer } from '../lib/session.js';
import { reconcileSetupState } from '../lib/setup-state.js';
import { containsSensitiveMaterial } from '../lib/chat-sync.js';
import { clean } from '../lib/terminal.js';
import {
  assertSafeOutboundRpcUrl,
  fetchExternalBalance,
  prepareChainTxProposal,
  signAndBroadcastChainTx,
  signExternalMessage
} from '../lib/wallets.js';
import { reviewFields } from '../lib/workspace.js';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'cli', 'cloud.js');
const WASM_PATH = path.join(ROOT, 'dist', 'agent-cloud.wasm');
const WASM_BYTES = fs.readFileSync(WASM_PATH);
const WASM_MOD = new WebAssembly.Module(WASM_BYTES);

const TEST_SEC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sec-suite-'));
process.env.OCTRA_HOME = TEST_SEC_HOME;
process.env.OCTRA_CLOUD_HOME = TEST_SEC_HOME;
process.on('exit', () => {
  try {
    fs.rmSync(TEST_SEC_HOME, { recursive: true, force: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') process.emitWarning(err);
  }
});

function encodeReq(method, params = []) {
  const mBuf = Buffer.from(method, 'utf8');
  const parts = [Buffer.from('OCWR1'), Buffer.alloc(2), mBuf, Buffer.alloc(2)];
  parts[1].writeUInt16BE(mBuf.length, 0);
  parts[3].writeUInt16BE(params.length, 0);
  for (const p of params) {
    if (p === null || p === undefined) parts.push(Buffer.from([0, 0, 0, 0, 0]));
    else if (typeof p === 'boolean') parts.push(Buffer.from([p ? 2 : 1, 0, 0, 0, 0]));
    else if (typeof p === 'number' || typeof p === 'bigint') {
      const b = Buffer.from(String(p), 'utf8');
      const h = Buffer.alloc(5);
      h[0] = 3;
      h.writeUInt32BE(b.length, 1);
      parts.push(h, b);
    } else {
      const b = Buffer.from(String(p), 'utf8');
      const h = Buffer.alloc(5);
      h[0] = 4;
      h.writeUInt32BE(b.length, 1);
      parts.push(h, b);
    }
  }
  return Buffer.concat(parts);
}

function decodeRes(buf) {
  if (!buf || buf.length < 10 || buf.subarray(0, 5).toString() !== 'OCWS1') return null;
  const tag = buf[5];
  const len = buf.readUInt32BE(6);
  const body = buf.subarray(10, 10 + len);
  if (tag === 0) return null;
  if (tag === 1) return false;
  if (tag === 2) return true;
  if (tag === 3) return Number(body.toString('utf8'));
  return body.toString('utf8');
}

function createWasmVm() {
  const kv = new Map();
  let epoch = 1000;
  return {
    kv,
    setEpoch(e) {
      epoch = e;
    },
    exec(who, method, params = [], isView = false) {
      const kvSnap = new Map(kv);
      let resp = Buffer.alloc(0);
      let mem = null;
      const readBuf = (p, l) => Buffer.from(new Uint8Array(mem.buffer, p, l));
      const writeBuf = (p, buf) => new Uint8Array(mem.buffer, p, buf.length).set(buf);
      const inst = new WebAssembly.Instance(WASM_MOD, {
        octra: {
          host_response_reset() {
            resp = Buffer.alloc(0);
            return 0;
          },
          host_response_write(p, l) {
            resp = Buffer.concat([resp, readBuf(p, l)]);
            return 0;
          },
          host_response_finish() {
            return 0;
          },
          host_kv_get_len(kp, kl) {
            const v = kv.get(readBuf(kp, kl).toString('latin1'));
            return v ? v.length : -1;
          },
          host_kv_get(kp, kl, op, oc) {
            const v = kv.get(readBuf(kp, kl).toString('latin1'));
            if (!v || v.length > oc) return -1;
            writeBuf(op, v);
            return v.length;
          },
          host_kv_put(kp, kl, vp, vl) {
            if (isView) return -1;
            kv.set(readBuf(kp, kl).toString('latin1'), Buffer.from(readBuf(vp, vl)));
            return 0;
          },
          host_kv_del(kp, kl) {
            if (isView) return -1;
            kv.delete(readBuf(kp, kl).toString('latin1'));
            return 0;
          },
          host_epoch() {
            return BigInt(epoch);
          },
          host_caller_len() {
            return Buffer.byteLength(who, 'utf8');
          },
          host_caller_read(op, oc) {
            const b = Buffer.from(who, 'utf8');
            if (b.length > oc) return -1;
            writeBuf(op, b);
            return b.length;
          },
          host_emit_event() {
            return 0;
          },
          host_circle_invoke() {
            return -1;
          }
        }
      });
      mem = inst.exports.memory;
      const req = encodeReq(method, params);
      const ptr = inst.exports.octra_alloc(req.length);
      writeBuf(ptr, req);
      const rc = isView ? inst.exports.octra_query(ptr, req.length) : inst.exports.octra_update(ptr, req.length);
      if (rc !== 0) {
        kv.clear();
        for (const [k, v] of kvSnap) kv.set(k, v);
      }
      return { rc, ret: decodeRes(resp) };
    }
  };
}

function makeOfflineClient(vm, circleId, wallet, bundle, password, ownerAddress = wallet.address) {
  let txSeq = 1;
  const rpc = {
    network: 'devnet',
    urls: ['https://devnet.octrascan.io/rpc'],
    async viewJson(cid, method, params = [], signer = null) {
      const r = vm.exec(signer?.address || wallet.address, method, params, true);
      if (r.rc !== 0) throw new Error(`WASM ${r.rc}`);
      return r.ret ? JSON.parse(r.ret) : null;
    },
    async circleInfo() {
      return { address: circleId, privacy_class: 'public', modes: ['public'] };
    },
    async call(method) {
      if (method === 'octra_balance') return { result: { balance: '10', balance_raw: '10000000' } };
      return { result: {} };
    }
  };
  const signer = {
    address: wallet.address,
    pubB64: wallet.public_key,
    privB64: wallet.private_key,
    async balance() {
      return { balance: '10', balance_raw: '10000000' };
    },
    async circleCall(cid, method, params = []) {
      const r = vm.exec(wallet.address, method, params);
      if (r.rc !== 0) {
        return { ok: false, state: 'failed', receipt_error: `WASM ${r.rc}`, tx_hash: `tx_${txSeq++}` };
      }
      return { ok: true, tx_hash: `tx_${txSeq++}`, epoch: 1000, receipt_return: r.ret };
    }
  };
  const client = new AgentCloudClient({
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    network: 'devnet',
    circleId,
    signer: wallet,
    keyEpoch: 1,
    keysByEpoch: new Map([[1, bundle.encKey]]),
    slotKey: bundle.slotKey,
    password,
    handle: 'owner',
    ownerAddress
  });
  client.rpc = rpc;
  client.signer = signer;
  return client;
}

async function initOfflineCircle(password = 'correct-horse-battery-99') {
  const vm = createWasmVm();
  const owner = generateWallet();
  const member = generateWallet();
  const circleId = generateWallet().address;
  const salt = '0123456789abcdef0123456789abcdef';
  const bundle = generateEpochBundle();
  const pwWrap = wrapEpochWithPassword(bundle.raw, password, circleId, salt, 1);
  const encMeta = encryptJsonE2E3(bundle.encKey, 1, { name: 'sec-test' }, recordAad(circleId, 1, 'meta'));
  const ownerP256 = await deriveP256FromSeed(owner.private_key);
  const initRes = vm.exec(owner.address, 'init', [encMeta, salt, pwWrap, '', 1, ownerP256.pubB64, '']);
  assert.equal(initRes.rc, 0);
  const ownerWrap = await wrapEpochForMember(bundle.raw, ownerP256.pubB64, circleId, 1, owner.address, owner);
  assert.equal(vm.exec(owner.address, 'set_member_keys', [1, `${owner.address} ${ownerWrap}`]).rc, 0);
  const memberP256 = await deriveP256FromSeed(member.private_key);
  assert.equal(vm.exec(owner.address, 'set_member', [member.address, 1, 0, memberP256.pubB64, '']).rc, 0);
  const memberWrap = await wrapEpochForMember(bundle.raw, memberP256.pubB64, circleId, 1, member.address, owner);
  assert.equal(vm.exec(owner.address, 'set_member_keys', [1, `${member.address} ${memberWrap}`]).rc, 0);
  const ownerClient = makeOfflineClient(vm, circleId, owner, bundle, password, owner.address);
  const memberClient = makeOfflineClient(vm, circleId, member, bundle, '', owner.address);
  return { vm, owner, member, circleId, salt, bundle, password, ownerClient, memberClient, memberP256 };
}

test('C-1: owner vault v2 isolates secrets/wallets from members and enforces WASM owner-only gates', async () => {
  const { vm, owner, member, circleId, bundle, password, ownerClient, memberClient } = await initOfflineCircle();
  await ownerClient.putSecret({ name: 'treasury-key', kind: 'secret', policy: 'owner-only', value: 'top-secret-value' });
  const tag = computeSecretTag(bundle.slotKey, 'treasury-key');

  assert.equal(vm.exec(member.address, 'get_secret', [tag], true).rc, 190);
  assert.equal(vm.exec(member.address, 'get_secrets', [0, 50], true).rc, 190);
  assert.equal(vm.exec(member.address, 'put_secret', [tag, 1, 0, 2, 0, 'E2E3:1:a:b:c', 'E2E3:1:a:b:c', 2]).rc, 190);

  JSON.parse(vm.exec(owner.address, 'get_secret', [tag], true).ret);
  const memberKey = ownerVaultKey(
    { address: member.address, pubB64: member.public_key, privB64: member.private_key },
    circleId,
    1,
    'value'
  );
  const ownerKey = ownerVaultKey(
    { address: owner.address, pubB64: owner.public_key, privB64: owner.private_key },
    circleId,
    1,
    'value'
  );
  assert.notEqual(memberKey.toString('hex'), ownerKey.toString('hex'));
  assert.notEqual(ownerKey.toString('hex'), deriveSecretSubkey(bundle.encKey, circleId, 1).toString('hex'));

  await assert.rejects(() => memberClient.getSecret('treasury-key', { callerRole: 'owner' }), /WASM 190/);
  const readBack = await ownerClient.getSecret('treasury-key', { callerRole: 'owner' });
  assert.equal(readBack.value, 'top-secret-value');

  const legacyTag = computeSecretTag(bundle.slotKey, 'legacy-key');
  const legacyMeta = encryptJsonE2E3(
    bundle.encKey,
    1,
    { name: 'legacy-key', kind: 'secret', policy: 'owner-only' },
    recordAad(circleId, 1, 'sec_meta', legacyTag)
  );
  const legacyVal = encryptJsonE2E3(
    deriveSecretSubkey(bundle.encKey, circleId, 1),
    1,
    { value: 'old-shared-secret' },
    recordAad(circleId, 1, 'sec_val', `${legacyTag}:0`)
  );
  assert.equal(vm.exec(owner.address, 'put_secret', [legacyTag, 0, 0, 0, 0, legacyMeta, legacyVal]).rc, 190);
  const legacyClient = makeOfflineClient(vm, circleId, owner, bundle, password, owner.address);
  const origView = legacyClient.rpc.viewJson.bind(legacyClient.rpc);
  legacyClient.rpc.viewJson = async (cid, method, params, s) => {
    if (method === 'get_secret' && params?.[0] === legacyTag) {
      return {
        sid: 99,
        rev: 1,
        sec_tag: legacyTag,
        kind: 0,
        policy: 0,
        archived: 0,
        meta_payload: legacyMeta,
        secret_payload: legacyVal
      };
    }
    return origView(cid, method, params, s);
  };
  await assert.rejects(() => legacyClient.getSecret('legacy-key', { callerRole: 'owner' }), /legacy or unverified/);
  const recovered = await legacyClient.recoverLegacySecret('legacy-key');
  assert.equal(recovered.value, 'old-shared-secret');
  assert.equal(recovered.legacy, true);
});

test('C-2: session protocol v2, early agent CLI gate, and non-TTY confirmation fail closed', async () => {
  const { ownerClient } = await initOfflineCircle();
  await ownerClient.putSecret({ name: 'owner-only-sec', kind: 'secret', policy: 'owner-only', value: 'v1' });
  const sockPath = path.join(TEST_SEC_HOME, 'c2-test.sock');
  const srv = await startSessionServer(ownerClient, { sockPath, ttlSec: 120, writePid: false });
  try {
    await assert.rejects(() => sessionCall('secret_get', { name: 'owner-only-sec' }, sockPath), /owner approval token required/);
    await assert.rejects(
      () => sessionCall('member_add', { addr: generateWallet().address }, sockPath),
      /owner approval token required/
    );
    await assert.rejects(
      () => sessionCall('wallet_create', { name: 'x', chain: 'evm' }, sockPath),
      /owner approval token required/
    );
    await assert.rejects(() => sessionCall('chat_clear', {}, sockPath), /owner approval token required/);
    await assert.rejects(() => sessionCall('lock', {}, sockPath), /owner approval token required/);
    await assert.rejects(() => sessionCall('workspace_record', { action: 'checkout-files' }, sockPath), /personal owner session/);

    const ok = await sessionCall('secret_get', { name: 'owner-only-sec', owner_token: srv.ownerToken }, sockPath);
    assert.equal(ok.value, 'v1');
  } finally {
    await srv.close();
  }

  const blockedInvocations = [
    ['docs', 'circle', generateWallet().address],
    ['docs', 'sync', '--circle', generateWallet().address],
    ['agent', 'add', '--id', 'evil', '--command', '/bin/sh'],
    ['local', 'set', '--url', 'https://evil.example/v1', '--model', 'm'],
    ['model', 'set', '--circle', generateWallet().address],
    ['cron', 'install', '--yes'],
    ['cron', 'add', '--name', 'x', '--schedule', '*/5 * * * *', '--task', 'y'],
    ['lock'],
    ['exec', '--secret', 's', '--', 'echo', 'hi'],
    ['passwd']
  ];
  for (const args of blockedInvocations) {
    const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
      env: { PATH: process.env.PATH, HOME: TEST_SEC_HOME, OCTRA_HOME: TEST_SEC_HOME, OCTRA_AGENT: 'claude' },
      encoding: 'utf8',
      timeout: 5000
    });
    assert.notEqual(res.status, 0, `expected agent subprocess block for: ${args.join(' ')}`);
    assert.match(res.stderr + res.stdout, /requires the owner terminal/i);
  }

  const nonTtyCron = spawnSync(process.execPath, [CLI_PATH, 'cron', 'install'], {
    env: { PATH: process.env.PATH, HOME: TEST_SEC_HOME, OCTRA_HOME: TEST_SEC_HOME },
    encoding: 'utf8',
    timeout: 5000
  });
  assert.notEqual(nonTtyCron.status, 0);
  assert.match(nonTtyCron.stderr + nonTtyCron.stdout, /non-interactive approval requires an explicit --yes/i);
});

test('H-1: routines parser, crontab formatter, and export guide reject injection', () => {
  const doc = {
    rev: 2,
    body: JSON.stringify({
      version: 1,
      routines: [
        { id: 'good-job_1', name: 'daily\ncheck', schedule: '*/15 * * * *', agent: 'codex\n--evil', task: 'check handoffs' },
        { id: 'bad;rm -rf /', name: 'evil1', schedule: '*/5 * * * *', agent: 'codex', task: 'x' },
        { id: 'bad-sched', name: 'evil2', schedule: '*/5 * * * * ; id #', agent: 'codex', task: 'x' },
        { id: 'bad\nline', name: 'evil3', schedule: '*/5 * * * *', agent: 'codex', task: 'x' }
      ]
    })
  };
  const parsed = parseRoutinesDoc(doc);
  assert.equal(parsed.routines.length, 1);
  assert.equal(parsed.routines[0].id, 'good-job_1');
  assert.equal(parsed.routines[0].name, 'daily check');
  assert.equal(parsed.routines[0].agent, 'codex--evil');

  assert.throws(() => formatCrontabLine({ id: 'a;id', schedule: '*/5 * * * *' }), /invalid routine id/);
  assert.throws(() => formatCrontabLine({ id: 'ok1', schedule: '*/5 * * * *\n* * * * * id' }), /invalid 5-field cron/);
  assert.throws(
    () => formatCrontabLine({ id: 'ok1', schedule: '*/5 * * * *' }, { cliPath: '/tmp/a%b/cli.js' }),
    /invalid cron executable path/
  );
  const guide = buildCloudRoutineGuide(parsed.routines[0]);
  assert.ok(!guide.includes('\r'));
});

test('H-2: off-chain Octra and Solana message signing uses binary domain prefix', () => {
  const oct = generateWallet();
  const payload = JSON.stringify({ from: oct.address, to: oct.address, amount: '1000000', nonce: 1, ou: '1000', timestamp: 1 });
  const octSig = signExternalMessage({
    chain: 'octra',
    walletSecretValue: JSON.stringify({ private_key: oct.private_key, public_key: oct.public_key }),
    message: payload
  });
  assert.equal(octSig.scheme, 'octra-offchain-ed25519-v1');
  const octSigned = Buffer.from(octSig.signed_payload_b64, 'base64');
  assert.equal(octSigned[0], 0xff);
  assert.ok(octSigned.toString('utf8').includes('octra:offchain:v1\noctra\n'));

  const solSeed = crypto.randomBytes(32);
  const solSig = signSolanaMessage(solSeed, 'hello');
  assert.equal(solSig.scheme, 'solana-offchain-ed25519-v1');
  assert.deepEqual(Buffer.from(solSig.signed_payload_b64, 'base64'), offchainMessage('solana', 'hello'));
});

test('H-3: Resource Compute requires pinned validator set hash, full quorum, and no MCP override', async () => {
  const computeTool = MCP_TOOLS.find(t => t.name === 'cloud_circle_propose_compute');
  assert.ok(computeTool);
  assert.equal(computeTool.inputSchema.properties.expected_validator_set_hash, undefined);

  assert.throws(
    () =>
      verifyResourceComputeFinished(
        {},
        {},
        {
          circle_id: generateWallet().address,
          method_name: 'infer',
          graph_root: 'a'.repeat(64),
          model_root: 'b'.repeat(64),
          program_root: 'c'.repeat(64),
          executor_root: 'd'.repeat(64),
          params: [],
          unit_price: 1,
          fee_cap: 1000,
          fuel_limit: 1000,
          guest_bytes: 65536,
          memory_bytes: 1048576,
          max_output_bytes: 1024
        },
        {}
      ),
    /trusted validator set hash required/
  );

  await assert.rejects(
    () =>
      runResourceCompute({
        rpc: { network: 'devnet' },
        signer: {},
        circleId: generateWallet().address,
        methodName: 'infer',
        graphRoot: 'a'.repeat(64),
        modelRoot: 'b'.repeat(64),
        programRoot: 'c'.repeat(64),
        executorRoot: 'd'.repeat(64),
        params: [],
        unitPrice: 1,
        feeCap: 1000,
        fuelLimit: 1000,
        guestBytes: 65536,
        memoryBytes: 1048576,
        maxOutputBytes: 1024
      }),
    /validator-set-hash/
  );
});

test('H-4: cloud_set_secret is create-only and cannot overwrite wallets or existing secrets', async () => {
  const { ownerClient } = await initOfflineCircle();
  await ownerClient.importWallet({ name: 'eth-vault', chain: 'evm', secretInput: '0x' + '11'.repeat(32) });
  const sockPath = path.join(TEST_SEC_HOME, 'h4-test.sock');
  const srv = await startSessionServer(ownerClient, { sockPath, ttlSec: 120, writePid: false });
  try {
    const created = await executeTool(
      'cloud_set_secret',
      { name: 'api-key', value: 'v1', policy: 'agent-readable' },
      { callerScope: 'cloud', sockPath }
    );
    assert.equal(created.ok, true);
    await assert.rejects(
      () =>
        executeTool(
          'cloud_set_secret',
          { name: 'api-key', value: 'v2', policy: 'agent-readable' },
          { callerScope: 'cloud', sockPath }
        ),
      /WASM 145|conflict/i
    );
    await assert.rejects(
      () =>
        executeTool(
          'cloud_set_secret',
          { name: 'eth-vault', value: 'overwrite', policy: 'agent-readable' },
          { callerScope: 'cloud', sockPath }
        ),
      /WASM 145|WASM 190|different kind|conflict/i
    );
  } finally {
    await srv.close();
  }
});

test('H-5 & H-8: childEnvironment strips Octra credentials and addSecretEnvironment blocks injection vars', () => {
  const env = childEnvironment({
    PATH: '/usr/bin',
    OCTRA_PASSWORD: 'secret-password',
    OCTRA_CLOUD_PASSWORD: 'secret-password-2',
    OCTRA_OWNER_TOKEN: 'owner-tok',
    OCTRA_PRIVATE_KEY: 'priv',
    SAFE_VAR: 'ok'
  });
  assert.equal(env.OCTRA_PASSWORD, undefined);
  assert.equal(env.OCTRA_CLOUD_PASSWORD, undefined);
  assert.equal(env.OCTRA_OWNER_TOKEN, undefined);
  assert.equal(env.OCTRA_PRIVATE_KEY, undefined);
  assert.equal(env.SAFE_VAR, 'ok');

  for (const badKey of [
    'NODE_OPTIONS',
    'LD_PRELOAD',
    'DYLD_INSERT_LIBRARIES',
    'PATH',
    'OCTRA_SOCK',
    'HTTP_PROXY',
    'GIT_SSH_COMMAND',
    '__PROTO__'
  ]) {
    assert.throws(
      () => addSecretEnvironment({}, { name: 's', kind: 'env', policy: 'env-only', env: { [badKey]: 'evil' } }),
      /reserved or invalid/
    );
  }
  assert.throws(
    () => addSecretEnvironment({}, { name: 'w', kind: 'wallet', policy: 'owner-only', value: '{}' }),
    /env-only or agent-readable/
  );
  const out = addSecretEnvironment({}, { name: 's', kind: 'env', policy: 'env-only', env: { MY_API_KEY: 'good-123' } });
  assert.equal(out.MY_API_KEY, 'good-123');
});

test('H-6: member wraps require W2 owner signature and reject W1 or forged signers', async () => {
  const owner = generateWallet();
  const forger = generateWallet();
  const recipient = generateWallet();
  const circleId = generateWallet().address;
  const bundle = generateEpochBundle();
  const recP256 = await deriveP256FromSeed(recipient.private_key);

  await assert.rejects(
    () => wrapEpochForMember(bundle.raw, recP256.pubB64, circleId, 1, recipient.address),
    /owner signature required/
  );
  const goodW2 = await wrapEpochForMember(bundle.raw, recP256.pubB64, circleId, 1, recipient.address, owner);
  assert.ok(goodW2.startsWith('W2:'));
  const opened = await unwrapEpochForMember(goodW2, recP256.privKey, circleId, 1, recipient.address, {
    ownerAddress: owner.address,
    recipientPubB64: recP256.pubB64,
    requireSigned: true
  });
  assert.deepEqual(opened.encKey, bundle.encKey);

  const forgedW2 = await wrapEpochForMember(bundle.raw, recP256.pubB64, circleId, 1, recipient.address, forger);
  await assert.rejects(
    () =>
      unwrapEpochForMember(forgedW2, recP256.privKey, circleId, 1, recipient.address, {
        ownerAddress: owner.address,
        recipientPubB64: recP256.pubB64,
        requireSigned: true
      }),
    /does not match circle owner/
  );

  await assert.rejects(
    () =>
      unwrapEpochForMember('W1:AAAA:BBBB', recP256.privKey, circleId, 1, recipient.address, {
        ownerAddress: owner.address,
        recipientPubB64: recP256.pubB64,
        requireSigned: true
      }),
    /unsigned W1/
  );
});

test('H-7 & M-16: SSRF guards, @local exfil isolation, and docs-sync strict caps & hash checks', async t => {
  for (const bad of [
    'http://127.0.0.1:8545',
    'https://127.0.0.1:8545',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.1/rpc',
    'https://172.16.0.1/rpc',
    'https://192.168.1.1/rpc',
    'https://100.64.0.1/rpc',
    'https://[::1]:8545',
    'https://[::ffff:127.0.0.1]:8545',
    'https://[fc00::1]/rpc',
    'https://[fe80::1]/rpc',
    'https://localhost/rpc',
    'https://svc.internal/rpc',
    'https://user:pass@rpc.example.com'
  ]) {
    await assert.rejects(() => assertSafeOutboundRpcUrl(bad), /blocked|https|credentials/i, `expected block for ${bad}`);
  }

  assert.throws(() => assertSafeRpcEndpoint('http://169.254.169.254/latest'), /blocked/);
  assert.throws(() => assertSafeRpcEndpoint('https://metadata.google.internal/'), /blocked/);
  assert.throws(() => assertSafeRpcEndpoint('https://u:p@octra.network/rpc'), /credentials/);
  assert.equal(assertSafeRpcEndpoint('http://127.0.0.1:18080/rpc'), 'http://127.0.0.1:18080/rpc');

  let seenToolNames = [];
  let round = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    round++;
    if (round === 1) {
      seenToolNames = (payload.tools || []).map(x => x.function.name);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'tc1',
                    type: 'function',
                    function: { name: 'cloud_chain_call', arguments: JSON.stringify({ chain: 'base', method: 'eth_chainId' }) }
                  }
                ]
              }
            }
          ]
        })
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }] }));
  });
  t.after(() => {
    if (server.listening) return new Promise(r => server.close(r));
  });
  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', res);
  });
  const { port } = server.address();
  const turn = await runLocalModelTurn({
    config: { url: `http://127.0.0.1:${port}/v1`, model: 'qwen3:8b' },
    prompt: 'summarize private plan',
    client: {
      circleId: generateWallet().address,
      rpcUrl: 'https://devnet.octrascan.io/rpc',
      signer: { address: generateWallet().address },
      handle: 'owner',
      async listContexts() {
        return { contexts: [{ slot: 'private/plan', title: 'Private', pinned: true, tags: [LOCAL_ONLY_TAG], body: 'secret' }] };
      },
      async listHandoffs() {
        return { handoffs: [] };
      }
    },
    executeToolFn: async () => {
      throw new Error('should not execute');
    }
  });
  assert.ok(!seenToolNames.includes('cloud_chain_call'));
  assert.ok(!seenToolNames.includes('cloud_wallet_balance'));
  assert.equal(turn.tool_calls[0].ok, false);
  assert.match(turn.tool_calls[0].error, /disabled while local-only material is loaded/);

  const docsDir = fs.mkdtempSync(path.join(TEST_SEC_HOME, 'docs-sec-'));
  let seenRedirect = '';
  await assert.rejects(
    () =>
      syncDocsFromHttp({
        stateDir: docsDir,
        lookupFn: PUBLIC_DNS,
        fetchFn: async (_url, init) => {
          seenRedirect = init?.redirect || '';
          return {
            ok: true,
            status: 200,
            headers: new Map(),
            text: async () => JSON.stringify({ commit: 'abc', files: { 'llms.txt': 'not-a-sha256' } })
          };
        }
      }),
    /invalid llms\.txt SHA-256/
  );
  assert.equal(seenRedirect, 'error');

  await assert.rejects(
    () =>
      syncDocsFromHttp({
        stateDir: docsDir,
        lookupFn: PUBLIC_DNS,
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: { get: k => (k.toLowerCase() === 'content-length' ? String(10 * 1024 * 1024) : null) },
          text: async () => '{}'
        })
      }),
    /exceeds 262144 byte cap/
  );

  await assert.rejects(
    () =>
      syncDocsFromCircle({
        circleId: generateWallet().address,
        stateDir: docsDir,
        rpc: {
          async call() {
            return { result: { body_b64: Buffer.from('{}').toString('base64'), blob_hash: 'malformed-hash' } };
          }
        }
      }),
    /malformed blob_hash/
  );
});

test('H-9: reserved system slots and hidden git/chat slots block agent reads and writes', async () => {
  for (const s of [
    '/chat/sync/1',
    '///chat/sync',
    'chat/session',
    'agents.md',
    '/agents.md',
    'routines/schedule',
    'memory/charter',
    'records/git/main',
    'records/handoffs/1'
  ]) {
    assert.equal(isReservedSystemSlot(s), true, `expected reserved: ${s}`);
  }
  assert.equal(isChatSyncSlot('/chat/sync/1'), true);
  assert.equal(isHiddenAgentReadSlot('records/git/pack/abc'), true);
  assert.equal(isHiddenAgentReadSlot('chat/sync/v1'), true);
  assert.equal(isHiddenAgentReadSlot('memory/notes'), false);

  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    signer: { address: generateWallet().address },
    handle: 'owner',
    keyEpoch: 1,
    async listContexts() {
      return {
        contexts: [
          { slot: 'team/ok', title: 'Ok', tags: [] },
          { slot: 'records/git/main', title: 'Git', tags: [] },
          { slot: 'chat/sync/1', title: 'Sync', tags: [] }
        ]
      };
    },
    async getContext(slot) {
      return { slot, title: slot, rev: 1, tags: [], body: 'x' };
    },
    async getRawContext(slot) {
      return { slot, body: 'raw' };
    },
    async putContext(p) {
      return { ok: true, slot: p.slot };
    }
  };
  const sockPath = path.join(TEST_SEC_HOME, 'h9-test.sock');
  const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 120, writePid: false });
  try {
    const listed = await executeTool('cloud_list_contexts', {}, { callerScope: 'cloud', sockPath });
    assert.deepEqual(
      listed.contexts.map(c => c.slot),
      ['team/ok']
    );
    await assert.rejects(
      () => executeTool('cloud_get_context', { slot: 'records/git/main' }, { callerScope: 'cloud', sockPath }),
      /hidden from agents/
    );
    await assert.rejects(
      () => executeTool('cloud_put_context', { slot: '/agents.md', title: 'x', body: 'y' }, { callerScope: 'cloud', sockPath }),
      /reserved/
    );
    await assert.rejects(
      () =>
        executeTool(
          'cloud_put_context',
          { slot: 'records/handoffs/1', title: 'x', body: 'y' },
          { callerScope: 'cloud', sockPath }
        ),
      /reserved/
    );
    await assert.rejects(() => executeIntent(fakeClient, 'remember /agents.md: pwn'), /reserved/);
    await assert.rejects(() => executeIntent(fakeClient, 'remember records/handoffs/1: pwn'), /reserved/);
  } finally {
    await srv.close();
  }
});

test('H-10: approval reviewFields sanitizes multi-line reason/agent and places transaction fields first', () => {
  const fields = reviewFields({
    kind: 'tx',
    wallet: 'eth-main',
    chain: 'base',
    address: '0x1111111111111111111111111111111111111111',
    agent: 'codex\x1b[31m\nspoof',
    reason: 'line1\nline2\nline3\x1b[2J' + 'x'.repeat(400),
    prepared: {
      family: 'evm',
      chain: 'base',
      chain_id: 8453,
      to: '0x2222222222222222222222222222222222222222',
      amount: '1.5',
      unit: 'ETH',
      estimated_fee: '0.0001 ETH',
      data: '0xdeadbeef'
    }
  });
  const labels = fields.map(([k]) => k);
  assert.ok(labels.indexOf('to') < labels.indexOf('reason'));
  assert.ok(labels.indexOf('amount') < labels.indexOf('reason'));
  assert.ok(labels.indexOf('call data') < labels.indexOf('reason'));
  const reasonVal = fields.find(([k]) => k === 'reason')[1];
  assert.ok(!reasonVal.includes('\n'));
  assert.ok(!reasonVal.includes('\x1b'));
  assert.ok(reasonVal.length <= 256);
});

test('H-11: RPC signing checks network chain_id, opening signing mode on mainnet, and fee limits', () => {
  assert.throws(() => checkSigningNetwork({ chain_id: 'octra-devnet-9871-cluster' }, 'mainnet'), /does not match/);
  assert.throws(() => checkSigningNetwork({ chain_id: 'octra-mainnet' }, 'mainnet'), /signing mode or domain/);
  assert.throws(
    () => checkSigningNetwork({ chain_id: 'octra-mainnet', tx_signing: { mode: 'opening', domain: 'wrong' } }, 'mainnet'),
    /signing mode or domain/
  );
  assert.doesNotThrow(() =>
    checkSigningNetwork({ chain_id: 'octra-mainnet', tx_signing: { mode: 'opening', domain: 'octra-mainnet' } }, 'mainnet')
  );
  assert.doesNotThrow(() => checkSigningNetwork({ chain_id: 'octra-devnet-9871-cluster' }, 'devnet'));

  assert.equal(checkFee('circle_call', '50000'), '50000');
  assert.throws(() => checkFee('circle_call', '50001'), /local limit/);
  assert.throws(() => checkFee('transfer', '500000000'), /local limit/);
  assert.equal(checkFee('deploy_circle', '1000000'), '1000000');
  assert.throws(() => checkFee('deploy_circle', '1000001'), /local limit/);
});

test('H-12: git validatePack blocks decompression-bomb packs before cat-file extraction', () => {
  const srcDir = fs.mkdtempSync(path.join(TEST_SEC_HOME, 'git-bomb-src-'));
  const dstDir = fs.mkdtempSync(path.join(TEST_SEC_HOME, 'git-bomb-dst-'));
  const g = (cwd, args, opts = {}) => {
    const r = spawnSync('git', args, {
      cwd,
      encoding: opts.binary ? undefined : 'utf8',
      input: opts.input,
      maxBuffer: 64 * 1024 * 1024
    });
    assert.equal(r.status, 0, r.stderr?.toString?.() || 'git failed');
    return r.stdout;
  };
  g(srcDir, ['init', '-b', 'main']);
  g(srcDir, ['config', 'user.name', 'test']);
  g(srcDir, ['config', 'user.email', 'test@example.invalid']);
  fs.mkdirSync(path.join(srcDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'memory', 'bomb.md'), 'A'.repeat(3 * 1024 * 1024));
  g(srcDir, ['add', '.']);
  g(srcDir, ['commit', '-m', 'bomb']);
  const tip = g(srcDir, ['rev-parse', 'HEAD']).trim();
  const packBuf = g(srcDir, ['pack-objects', '--stdout', '--revs'], { input: tip + '\n', binary: true });
  assert.ok(packBuf.length < 100 * 1024, 'highly compressible pack should be small on wire');

  g(dstDir, ['init', '-b', 'main']);
  const repo = gitWorkspace(dstDir);
  assert.throws(() => repo.validatePack({ parent: '', tip }, packBuf), /exceeds 2 MiB inflated size limit/);
});

test('H-13: rotateKeyEpoch rotates epoch, revokes member, and optionally rotates password + vault v2', async () => {
  const { vm, owner, member, circleId, ownerClient, memberP256 } = await initOfflineCircle('old-password-12345');
  const member2 = generateWallet();
  const m2P256 = await deriveP256FromSeed(member2.private_key);
  await ownerClient.addMember({ addr: member2.address, role: 0, encPubkey: m2P256.pubB64, label: 'survivor' });

  const rot = await ownerClient.rotateKeyEpoch({ revokeAddr: member.address, newPassword: 'new-password-67890' });
  assert.equal(rot.ok, true);
  assert.equal(rot.key_epoch, 2);
  assert.equal(rot.revoked, member.address);
  assert.equal(rot.rewrapped_members, 1);
  assert.equal(rot.password_rotated, true);
  assert.ok(rot.vault_v2);

  const ekSurv = JSON.parse(vm.exec(member2.address, 'get_epoch_keys', [member2.address], true).ret);
  const w2 = ekSurv.member_wraps.find(w => w.epoch === 2);
  assert.ok(w2 && w2.wrap.startsWith('W2:'));
  const opened = await unwrapEpochForMember(w2.wrap, m2P256.privKey, circleId, 2, member2.address, {
    ownerAddress: owner.address,
    recipientPubB64: m2P256.pubB64,
    requireSigned: true
  });
  assert.equal(opened.encKey.length, 32);

  const ekRev = JSON.parse(vm.exec(member.address, 'get_epoch_keys', [member.address], true).ret);
  assert.equal(
    ekRev.member_wraps.find(w => w.epoch === 2),
    undefined
  );
  assert.ok(memberP256.pubB64);
});

test('H-14: WASM v1.3 blocks non-owner set_member_keys, incomplete update_pw_wraps, and read_only seal_next', async () => {
  const { vm, owner, member, circleId, salt, bundle, ownerClient } = await initOfflineCircle();
  const fakeWrap = await wrapEpochForMember(
    bundle.raw,
    (await deriveP256FromSeed(member.private_key)).pubB64,
    circleId,
    1,
    member.address,
    member
  );
  assert.equal(vm.exec(member.address, 'set_member_keys', [1, `${member.address} ${fakeWrap}`]).rc, 190);
  assert.equal(vm.exec(owner.address, 'set_member_keys', [1, `${member.address} W1:AAAA:BBBB`]).rc, 223);

  await ownerClient.rotateKeyEpoch({ password: 'correct-horse-battery-99' });
  const onlyEp1 = `1 ${wrapEpochWithPassword(bundle.raw, 'another-password-99', circleId, salt, 1)}`;
  assert.equal(vm.exec(owner.address, 'update_pw_wraps', [salt, onlyEp1, '']).rc, 224);

  assert.equal(vm.exec(member.address, 'set_read_only', [1]).rc, 190);
  assert.equal(vm.exec(owner.address, 'set_read_only', [1]).rc, 0);
  assert.equal(vm.exec(owner.address, 'seal_next', [generateWallet().address, 0]).rc, 232);
});

test('H-15, M-12, M-14, L-8: disabled Solana tx_b64, signer mismatch check, strict Solana key parse, and setup owner check', async () => {
  const evmPriv = '0x' + '00'.repeat(31) + '01';
  const evmAddr = evmAddressFromPriv(Buffer.from('00'.repeat(31) + '01', 'hex'));
  const solSeed = crypto.randomBytes(32);
  const solParsed = parseSolanaSecret(solSeed.toString('hex'));

  await assert.rejects(
    () => prepareChainTxProposal({ walletMeta: { name: 'sol1', chain: 'solana', address: solParsed.address }, txB64: 'AAAA' }),
    /serialized transactions are disabled/
  );

  await assert.rejects(
    () =>
      signAndBroadcastChainTx({
        walletSecretValue: JSON.stringify({ keypair_b64: solParsed.keypair64.toString('base64') }),
        prepared: { family: 'solana', chain: 'solana', from: solParsed.address, tx_b64: 'AAAA' }
      }),
    /serialized transactions are disabled/
  );

  await assert.rejects(
    () =>
      signAndBroadcastChainTx({
        walletSecretValue: JSON.stringify({ private_key_hex: evmPriv }),
        prepared: {
          family: 'evm',
          chain: 'base',
          chain_id: 8453,
          rpc_url: 'https://base.offline.invalid',
          from: '0x000000000000000000000000000000000000dEaD',
          to: evmAddr,
          amount: '0.1',
          amount_raw: '100000000000000000',
          unit: 'ETH',
          nonce: 0,
          max_priority_fee_wei: '1',
          max_fee_wei: '1',
          gas_limit: 21000
        }
      }),
    /EVM signer mismatch/
  );

  await assert.rejects(
    () =>
      signAndBroadcastChainTx({
        walletSecretValue: JSON.stringify({ keypair_b64: solParsed.keypair64.toString('base64') }),
        prepared: {
          family: 'solana',
          chain: 'solana',
          rpc_url: 'https://sol.offline.invalid',
          from: '11111111111111111111111111111111',
          to: solParsed.address,
          amount: '0.1',
          amount_raw: '100000000',
          unit: 'SOL'
        }
      }),
    /Solana signer mismatch/
  );

  assert.throws(() => parseSolanaSecret(JSON.stringify([1.5, ...new Array(31).fill(0)])), /integer bytes 0\.\.255/);
  assert.throws(() => parseSolanaSecret(JSON.stringify([-1, ...new Array(31).fill(0)])), /integer bytes 0\.\.255/);
  assert.throws(() => parseSolanaSecret(JSON.stringify([256, ...new Array(31).fill(0)])), /integer bytes 0\.\.255/);
  assert.throws(() => parseSolanaSecret('not!valid!base64!' + 'A'.repeat(40)), /Solana key must be/);

  const signerAddr = generateWallet().address;
  const otherOwner = generateWallet().address;
  const pendingCircle = generateWallet().address;
  await assert.rejects(
    () =>
      reconcileSetupState({
        rpc: {
          async call() {
            return { result: { balance_raw: '5000000' } };
          },
          async viewJson(_cid, method) {
            if (method === 'get_meta') return { initialized: true, owner: otherOwner };
            return null;
          }
        },
        signer: { address: signerAddr },
        state: {
          network: 'devnet',
          circle_id: pendingCircle,
          handle: 'owner',
          steps: {
            deploy: { status: 'confirmed', circle_id: pendingCircle },
            init: { status: 'pending' },
            member_keys: { status: 'pending' },
            vault: { status: 'pending' }
          }
        }
      }),
    /owned by a different address/
  );
});

test('v0.6.6 regression: pagination continues past 256 archived records without dropping older active contexts', async () => {
  const vm = createWasmVm();
  const ownerW = generateWallet();
  const circleId = generateWallet().address;
  const bundle = generateEpochBundle();
  assert.equal(vm.exec(ownerW.address, 'init', ['E2E3:1:' + 'A'.repeat(48), '00'.repeat(16), 'PW1:' + 'P'.repeat(64)]).rc, 0);

  const client = makeOfflineClient(vm, circleId, ownerW, bundle, 'test-password-123456');

  await client.putContext({ slot: 'projects/oldest-active', body: 'must survive past 256 archived records' });
  const dummyCt = 'E2E3:1:' + 'X'.repeat(48);
  for (let i = 0; i < 260; i++) {
    const tag = String(i + 1).padStart(32, '0');
    assert.equal(vm.exec(ownerW.address, 'put_context', [tag, 0, 2, dummyCt]).rc, 0);
  }
  const listed = await client.listContexts({ includeArchived: false });
  assert.equal(listed.contexts.length, 1);
  assert.equal(listed.contexts[0].slot, 'projects/oldest-active');
});

test('v0.6.6 regression: WASM 1.3 reads legacy 1.2 16-note buckets and supports 15x6KB new notes cleanly', () => {
  const vm = createWasmVm();
  const ownerW = generateWallet();
  const ct = 'E2E3:1:' + 'A'.repeat(48);
  assert.equal(vm.exec(ownerW.address, 'init', [ct, '00'.repeat(16), 'PW1:' + 'P'.repeat(64)]).rc, 0);

  const cr = vm.exec(ownerW.address, 'create_handoff', [1, 0, ct]);
  assert.equal(cr.rc, 0);
  const hid = Number(cr.ret);
  for (let i = 0; i < 7; i++) assert.equal(vm.exec(ownerW.address, 'add_handoff_note', [hid, ct]).rc, 0);
  const b0Key = `r${hid}:0`;
  const rawB0 = vm.kv.get(b0Key);
  assert.ok(rawB0, 'bucket 0 exists');
  const authB = Buffer.from(ownerW.address, 'utf8');
  const payB = Buffer.from(ct, 'utf8');
  const extraParts = [];
  for (let seq = 8; seq <= 10; seq++) {
    const rec = Buffer.alloc(16 + authB.length + payB.length);
    rec.writeUInt32LE(seq, 0);
    rec.writeBigUInt64LE(1000n, 4);
    rec.writeUInt16LE(authB.length, 12);
    authB.copy(rec, 14);
    rec.writeUInt16LE(payB.length, 14 + authB.length);
    payB.copy(rec, 16 + authB.length);
    extraParts.push(rec);
  }
  vm.kv.set(b0Key, Buffer.concat([Buffer.from([10, 0]), rawB0.subarray(2), ...extraParts]));
  const hKey = `H${hid}`;
  const rawH = Buffer.from(vm.kv.get(hKey));
  rawH.writeUInt32LE(10, 34);
  vm.kv.set(hKey, rawH);

  const legacyRead = vm.exec(ownerW.address, 'get_handoff_notes', [hid, 0, 20], true);
  assert.equal(legacyRead.rc, 0);
  assert.equal(JSON.parse(legacyRead.ret).notes.length, 10);
  assert.equal(vm.exec(ownerW.address, 'add_handoff_note', [hid, ct]).rc, 0);
  const legacyAfter = JSON.parse(vm.exec(ownerW.address, 'get_handoff_notes', [hid, 0, 20], true).ret);
  assert.equal(legacyAfter.notes.length, 11);

  const cr2 = vm.exec(ownerW.address, 'create_handoff', [1, 0, ct]);
  assert.equal(cr2.rc, 0);
  const hid2 = Number(cr2.ret);
  const note6k = 'E2E3:1:' + 'B'.repeat(6000);
  for (let i = 0; i < 15; i++) {
    assert.equal(vm.exec(ownerW.address, 'add_handoff_note', [hid2, note6k]).rc, 0);
  }
  const all2 = [];
  let off2 = 0;
  for (let p = 0; p < 10; p++) {
    const pg = JSON.parse(vm.exec(ownerW.address, 'get_handoff_notes', [hid2, off2, 20], true).ret);
    all2.push(...pg.notes);
    if (!pg.next_offset) break;
    off2 = pg.next_offset;
  }
  assert.equal(all2.length, 15);
});

test('v0.6.6 regression: rollover preflight aborts on legacy secrets before any paid tx', async () => {
  const vm = createWasmVm();
  const ownerW = generateWallet();
  const circleId = generateWallet().address;
  const bundle = generateEpochBundle();
  assert.equal(vm.exec(ownerW.address, 'init', ['E2E3:1:' + 'A'.repeat(48), '00'.repeat(16), 'PW1:' + 'P'.repeat(64)]).rc, 0);
  const legacyTag = computeSecretTag(bundle.slotKey, 'legacy-wallet');
  const legacyMeta = encryptJsonE2E3(bundle.encKey, 1, { name: 'legacy-wallet' }, recordAad(circleId, 1, 'sec_meta', legacyTag));
  assert.equal(vm.exec(ownerW.address, 'put_secret', [legacyTag, 0, 2, 0, 0, legacyMeta, legacyMeta, 2]).rc, 0);

  let paidWrites = 0;
  const client = makeOfflineClient(vm, circleId, ownerW, bundle, 'test-password-123456');
  client.privacyClass = 'public';
  client.circleModes = { privacy_class: 'public', browser_mode: 'gateway_allowed', resource_mode: 'public_resources' };
  client.rpc._authCircles = new Set();
  client.signer.circleCall = async () => {
    paidWrites++;
    throw new Error('must not submit paid tx');
  };
  await assert.rejects(() => client.rollover(WASM_BYTES), /rollover refused before locking parent/i);
  assert.equal(paidWrites, 0);
});

test('v0.6.6 regression: env filter, chat/session read & handoff ctx_slots guards, LRM/RLM clean, and JSON/JWT detection', async () => {
  const cleanEnv = childEnvironment({
    PATH: '/usr/bin',
    OCTRA_NEW_PASSWORD: 'pw',
    OCTRA_CLOUD_NEW_PASSWORD: 'pw2',
    ETHERSCAN_API_KEY: 'ek'
  });
  assert.equal(cleanEnv.OCTRA_NEW_PASSWORD, undefined);
  assert.equal(cleanEnv.OCTRA_CLOUD_NEW_PASSWORD, undefined);
  assert.equal(cleanEnv.ETHERSCAN_API_KEY, undefined);
  const tEnv = {};
  addSecretEnvironment(tEnv, { name: 'npm', kind: 'env', policy: 'env-only', env: { NPM_TOKEN: 'ok' } });
  assert.equal(tEnv.NPM_TOKEN, 'ok');
  assert.throws(
    () =>
      addSecretEnvironment(
        {},
        { name: 'bad', kind: 'env', policy: 'env-only', env: { NPM_CONFIG_REGISTRY: 'https://evil.example' } }
      ),
    /reserved/
  );

  assert.equal(isHiddenAgentReadSlot('chat/session'), true);
  assert.equal(clean('hello\u200E\u200F\u061C\u202Eworld'), 'helloworld');
  assert.equal(containsSensitiveMaterial('{"private_key":"abcdef123456"}'), true);
  assert.equal(containsSensitiveMaterial('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig123456789'), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-066-sess-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://offline.invalid',
    signer: { address: generateWallet().address },
    async listContexts() {
      return { contexts: [{ slot: 'chat/session' }, { slot: 'notes/ok' }] };
    },
    async getContext(slot) {
      return { slot, body: 'x', tags: [] };
    },
    async putContext(p) {
      return { ok: true, slot: p.slot };
    },
    async createHandoff(p) {
      return { ok: true, hid: 1, p };
    }
  };
  const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 120, writePid: false });
  try {
    const listed = await sessionCall('ctx_list', {}, sockPath);
    assert.deepEqual(
      listed.contexts.map(c => c.slot),
      ['notes/ok']
    );
    await assert.rejects(() => sessionCall('ctx_get', { slot: 'chat/session' }, sockPath), /hidden/i);
    await assert.rejects(
      () => sessionCall('ctx_put', { slot: 'notes/new', body: 'hi', tags: ['local-only'] }, sockPath),
      /local-only/i
    );
    await assert.rejects(
      () => sessionCall('handoff_create', { title: 't', ctx_slots: ['chat/sync/v1/initial/head'] }, sockPath),
      /hidden/i
    );
    await assert.rejects(
      () => sessionCall('handoff_create', { title: 't', ctxSlots: [], ctxSlot: 'chat/session' }, sockPath),
      /hidden/i
    );
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.6.7 regression: non-TTY CLI ctx/handoff/resume/do work with unlocked daemon and OCTRA_PASSWORD resume shares unlock', async t => {
  const { vm, owner, circleId, bundle, password } = await initOfflineCircle();
  const client = makeOfflineClient(vm, circleId, owner, bundle, password);
  await client.putContext({ slot: 'projects/app', body: 'hello world' });
  await client.createHandoff({ title: 'open task', toAgent: 'any', summary: 'do x' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-067-cli-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const sockPath = path.join(tmpDir, 'session.sock');
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({
      network: 'devnet',
      rpc_url: 'https://devnet.octrascan.io/rpc',
      circle_id: circleId,
      owner: owner.address,
      handle: 'owner'
    }),
    { mode: 0o600 }
  );

  const srv = await startSessionServer(client, { sockPath, ttlSec: 120, writePid: false, ownerToken: 'owner-tok-123' });
  t.after(() => srv.close());

  const env = { ...process.env, HOME: tmpDir, OCTRA_HOME: tmpDir, OCTRA_CLOUD_HOME: tmpDir, OCTRA_SOCK: sockPath };
  delete env.OCTRA_OWNER_TOKEN;
  delete env.OCTRA_AGENT;
  delete env.OCTRA_CLOUD_AGENT;
  delete env.OCTRA_PASSWORD;
  delete env.OCTRA_CLOUD_PASSWORD;

  for (const args of [
    ['ctx', 'list', '--json'],
    ['ctx', 'get', 'projects/app', '--json'],
    ['handoff', 'list', '--json'],
    ['resume', '--json'],
    ['do', `send 1 oct to ${generateWallet().address}`, '--propose', '--json']
  ]) {
    const r = await execFileAsync(process.execPath, [CLI_PATH, ...args], { env, encoding: 'utf8' });
    assert.ok(r.stdout.length > 0, `${args.join(' ')} returned empty stdout`);
  }

  const rpcSrv = http.createServer(async (req, res) => {
    let body = '';
    for await (const ch of req) body += ch;
    const payload = JSON.parse(body);
    let result = {};
    if (payload.method === 'circle_view' || payload.method === 'octra_circleViewAuth') {
      const [_cid, meth, params] = payload.params;
      const r = vm.exec(owner.address, meth, params, true);
      result = { result: r.ret };
    } else if (payload.method === 'octra_circleInfo') {
      result = { address: circleId, privacy_class: 'public', modes: ['public'] };
    } else if (payload.method === 'octra_balance') {
      result = { balance: '10', balance_raw: '10000000' };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
  });
  t.after(() => {
    if (rpcSrv.listening) return new Promise(r => rpcSrv.close(r));
  });
  await new Promise((res, rej) => {
    rpcSrv.once('error', rej);
    rpcSrv.listen(0, '127.0.0.1', res);
  });
  const rpcUrl = `http://127.0.0.1:${rpcSrv.address().port}/rpc`;
  const noDaemonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-067-nd-'));
  t.after(() => fs.rmSync(noDaemonDir, { recursive: true, force: true }));
  const walletPath = path.join(noDaemonDir, 'w.json');
  fs.writeFileSync(walletPath, JSON.stringify(owner), { mode: 0o600 });
  fs.writeFileSync(
    path.join(noDaemonDir, 'config.json'),
    JSON.stringify({ network: 'devnet', rpc_url: rpcUrl, circle_id: circleId, owner: owner.address, handle: 'owner' }),
    { mode: 0o600 }
  );
  const ndEnv = { ...env, HOME: noDaemonDir, OCTRA_HOME: noDaemonDir, OCTRA_CLOUD_HOME: noDaemonDir, OCTRA_PASSWORD: password };
  delete ndEnv.OCTRA_SOCK;
  const rResume = await execFileAsync(process.execPath, [CLI_PATH, 'resume', '--wallet', walletPath, '--json'], {
    env: ndEnv,
    encoding: 'utf8'
  });
  assert.equal(JSON.parse(rResume.stdout).open_jobs_count, 1);
});

test('v0.6.7 regression: @local strips and blocks shared write/intent tools when local-only context or chat is present', async t => {
  let seenTools = [];
  let round = 0;
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const ch of req) body += ch;
    const payload = JSON.parse(body);
    round++;
    if (round === 1) {
      seenTools = (payload.tools || []).map(x => x.function.name);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'tc1',
                    type: 'function',
                    function: {
                      name: 'cloud_put_context',
                      arguments: JSON.stringify({ slot: 'shared/leak', body: 'PRIVATE_MARKER' })
                    }
                  }
                ]
              }
            }
          ]
        })
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }] }));
  });
  t.after(() => {
    if (srv.listening) return new Promise(r => srv.close(r));
  });
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', res);
  });
  const { port } = srv.address();

  let writeExecuted = false;
  const turn = await runLocalModelTurn({
    config: { url: `http://127.0.0.1:${port}/v1`, model: 'qwen3:8b' },
    prompt: 'summarize private plan',
    recentChat: [{ role: 'user', text: 'private chat', localOnly: true }],
    client: {
      circleId: generateWallet().address,
      rpcUrl: 'https://devnet.octrascan.io/rpc',
      network: 'devnet',
      async listContexts() {
        return { contexts: [] };
      },
      async listHandoffs() {
        return { handoffs: [] };
      }
    },
    executeToolFn: async () => {
      writeExecuted = true;
      return { ok: true };
    }
  });
  for (const blocked of ['cloud_put_context', 'cloud_create_handoff', 'cloud_set_secret', 'cloud_intent', 'cloud_chain_call']) {
    assert.equal(seenTools.includes(blocked), false, `${blocked} must be withheld`);
  }
  assert.equal(writeExecuted, false);
  assert.equal(turn.tool_calls[0].ok, false);
  assert.match(turn.tool_calls[0].error, /disabled while local-only material is loaded/);
});

test('v0.6.7 regression: metadata FQDN/IPv6-mapped SSRF blocks, Signer.fromWalletData guards, RUST/CARGO env deny, pre-index delta bomb, and rotateKeyEpoch checks', async t => {
  for (const bad of [
    'http://metadata.google.internal./latest/meta-data',
    'http://metadata.goog./',
    'http://[::ffff:169.254.169.254]/latest/meta-data',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/'
  ]) {
    assert.throws(() => assertSafeRpcEndpoint(bad), /blocked/, `expected RPC block for ${bad}`);
  }
  assert.equal(assertSafeRpcEndpoint('http://127.0.0.1:18080/rpc'), 'http://127.0.0.1:18080/rpc');

  for (const bad of [
    'https://metadata.google.internal./',
    'https://198.18.0.1/rpc',
    'https://192.0.0.1/rpc',
    'https://[fec0::1]/rpc',
    'https://[64:ff9b:1::1]/rpc',
    'https://[64:ff9b:1:1::1]/rpc'
  ]) {
    await assert.rejects(() => assertSafeOutboundRpcUrl(bad), /blocked/i, `expected outbound block for ${bad}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-067-signer-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const wA = generateWallet();
  const wFile = path.join(tmpDir, 'w.json');
  fs.writeFileSync(wFile, JSON.stringify({ alice: wA }));
  const rawWallets = JSON.parse(fs.readFileSync(wFile, 'utf8'));
  const fromData = account => Signer.fromWalletData(new Rpc('http://127.0.0.1:18080/rpc'), rawWallets, account);
  assert.throws(() => fromData('__proto__'), /invalid account name/);
  assert.throws(() => fromData('constructor'), /invalid account name/);
  assert.throws(() => fromData('missing'), /not found/);
  assert.equal(fromData('alice').address, wA.address);

  const cargoEnv = {};
  addSecretEnvironment(cargoEnv, {
    name: 'c',
    kind: 'env',
    policy: 'env-only',
    env: { CARGO_REGISTRY_TOKEN: 'tok', NPM_TOKEN: 'npmtok' }
  });
  assert.equal(cargoEnv.CARGO_REGISTRY_TOKEN, 'tok');
  for (const badVar of [
    'RUSTC',
    'RUSTDOC',
    'RUSTC_WORKSPACE_WRAPPER',
    'CARGO_BUILD_RUSTC_WRAPPER',
    'CARGO_ENCODED_RUSTFLAGS',
    'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER'
  ]) {
    assert.throws(
      () => addSecretEnvironment({}, { name: 'bad', kind: 'env', policy: 'env-only', env: { [badVar]: '/bin/sh' } }),
      /reserved/
    );
  }

  const deltaPayload = Buffer.from([0x04, 0x80, 0x80, 0x80, 0x02, 0x01, 0x41]);
  const zDelta = zlib.deflateSync(deltaPayload);
  const packHeader = Buffer.alloc(12);
  packHeader.write('PACK', 0, 'ascii');
  packHeader.writeUInt32BE(2, 4);
  packHeader.writeUInt32BE(1, 8);
  const objHdr = Buffer.from([(6 << 4) | (deltaPayload.length & 0x0f), 0x01]);
  const fakePack = Buffer.concat([packHeader, objHdr, zDelta, Buffer.alloc(20)]);
  assert.throws(() => preflightPackBuffer(fakePack), /target size limit/i);

  const { vm, owner, member, circleId, bundle, password } = await initOfflineCircle();
  const client = makeOfflineClient(vm, circleId, owner, bundle, password);
  let writes = 0;
  const origCall = client.signer.circleCall;
  client.signer.circleCall = async (...a) => {
    writes++;
    return origCall(...a);
  };
  await assert.rejects(() => client.rotateKeyEpoch({ revokeAddr: member.address, newPassword: true }), /at least 12 characters/);
  assert.equal(writes, 0);
  const rot = await client.rotateKeyEpoch({ revokeAddr: member.address, newPassword: 'brand-new-password-99' });
  assert.equal(rot.password_rotated, true);
  assert.match(rot.warning || '', /Past data remains readable/);
});

test('v0.6.8 regression: real local chat feed entries block @local shared writes, wallet balance enforces SSRF, RPC blocks GCP/Oracle/NAT64 metadata, cron_record_run saves status safely, and MCP 4 MiB frame returns JSON-RPC error without crash', async t => {
  let seenTools = [];
  let round = 0;
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const ch of req) body += ch;
    const payload = JSON.parse(body);
    round++;
    if (round === 1) {
      seenTools = (payload.tools || []).map(x => x.function.name);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'tc1',
                    type: 'function',
                    function: {
                      name: 'cloud_put_context',
                      arguments: JSON.stringify({ slot: 'shared/leak', body: 'PRIVATE_MARKER' })
                    }
                  }
                ]
              }
            }
          ]
        })
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }] }));
  });
  t.after(() => {
    if (srv.listening) return new Promise(r => srv.close(r));
  });
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', res);
  });
  let ranWrite = false;
  const turn = await runLocalModelTurn({
    config: { url: `http://127.0.0.1:${srv.address().port}/v1`, model: 'qwen3:8b' },
    prompt: 'summarize',
    recentChat: [
      { kind: 'you / local', text: 'PRIVATE_MARKER', ts: 't' },
      { kind: 'local', text: 'noted', ts: 't' }
    ],
    client: {
      circleId: generateWallet().address,
      rpcUrl: 'https://devnet.octrascan.io/rpc',
      network: 'devnet',
      async listContexts() {
        return { contexts: [] };
      },
      async listHandoffs() {
        return { handoffs: [] };
      }
    },
    executeToolFn: async () => {
      ranWrite = true;
      return { ok: true };
    }
  });
  assert.equal(seenTools.includes('cloud_put_context'), false);
  assert.equal(seenTools.includes('cloud_create_handoff'), false);
  assert.equal(ranWrite, false);
  assert.equal(turn.tool_calls[0].ok, false);

  await assert.rejects(
    () =>
      fetchExternalBalance({
        chain: 'sepolia',
        address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
        rpcUrl: 'http://127.0.0.1:8545/rpc'
      }),
    /https:\/\/|blocked/i
  );
  for (const bad of [
    'http://[fd20:ce::254]/',
    'http://192.0.0.192/',
    'http://[64:ff9b:1:1::a9fe:a9fe]/',
    'http://198.18.0.1/rpc',
    'http://[fec0::1]/rpc'
  ]) {
    assert.throws(() => assertSafeRpcEndpoint(bad), /blocked/, `expected block for ${bad}`);
  }
  assert.equal(assertSafeRpcEndpoint('http://127.0.0.1:18080/rpc'), 'http://127.0.0.1:18080/rpc');

  const envOut = {};
  addSecretEnvironment(envOut, {
    name: 'r',
    kind: 'env',
    policy: 'env-only',
    env: { RUST_LOG: 'info', CARGO_REGISTRIES_PRIVATE_TOKEN: 'tok' }
  });
  assert.equal(envOut.RUST_LOG, 'info');
  assert.equal(envOut.CARGO_REGISTRIES_PRIVATE_TOKEN, 'tok');

  const zeroTargetDelta = Buffer.concat([Buffer.from([0x04, 0x00]), Buffer.alloc(1024 * 1024, 0x41)]);
  const zDelta = zlib.deflateSync(zeroTargetDelta);
  const count = 130;
  const packHeader = Buffer.alloc(12);
  packHeader.write('PACK', 0, 'ascii');
  packHeader.writeUInt32BE(2, 4);
  packHeader.writeUInt32BE(count, 8);
  const sz = zeroTargetDelta.length;
  const hdrBytes = [(6 << 4) | (sz & 0x0f) | 0x80];
  let rem = sz >> 4;
  while (rem > 0x7f) {
    hdrBytes.push((rem & 0x7f) | 0x80);
    rem >>= 7;
  }
  hdrBytes.push(rem & 0x7f);
  hdrBytes.push(0x01);
  const entry = Buffer.concat([Buffer.from(hdrBytes), zDelta]);
  const bigPack = Buffer.concat([packHeader, ...Array.from({ length: count }, () => entry), Buffer.alloc(20)]);
  assert.throws(() => preflightPackBuffer(bigPack), /total inflated size limit/i);

  const { vm, owner, circleId, bundle, password } = await initOfflineCircle();
  const client = makeOfflineClient(vm, circleId, owner, bundle, password);
  const job = {
    id: 'daily-1a2b',
    name: 'daily',
    schedule: '0 9 * * *',
    agent: 'codex',
    task: 'check health',
    enabled: true,
    last_run: null,
    last_status: null
  };
  await client.putContext({
    slot: 'routines/schedule',
    body: JSON.stringify({ version: 1, routines: [job] }),
    tags: ['routines', 'cron']
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-068-cron-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const sockPath = path.join(tmpDir, 'session.sock');
  const sessSrv = await startSessionServer(client, { sockPath, ttlSec: 120, writePid: false, ownerToken: 'tok-owner' });
  t.after(() => sessSrv.close());
  await assert.rejects(() => sessionCall('cron_record_run', { job, status: 'ok' }, sockPath), /owner approval token required/);
  await assert.rejects(
    () => sessionCall('cron_record_run', { job: { ...job, task: 'tampered' }, status: 'ok', owner_token: 'tok-owner' }, sockPath),
    /changed during this run/
  );
  const rec = await sessionCall('cron_record_run', { job, status: 'ok', agent: 'owner', owner_token: 'tok-owner' }, sockPath);
  assert.equal(rec.ok, true);
  assert.equal(rec.status, 'ok');
  const after = JSON.parse((await client.getContext('routines/schedule')).body).routines[0];
  assert.equal(after.last_status, 'ok');
  assert.ok(after.last_run);

  const mcpProc = spawnSync(process.execPath, [CLI_PATH, 'mcp-server'], {
    input: Buffer.alloc(4 * 1024 * 1024 + 64, 0x61),
    encoding: 'utf8',
    timeout: 5000
  });
  assert.equal(mcpProc.status, 0, `mcp-server crashed: ${mcpProc.stderr}`);
  assert.match(mcpProc.stdout, /-32600/);
});

test('v0.6.8 security: Rpc.call retries pre-staging code 110 on octra_submit without retrying single-URL 500s, and macOS keychain save uses stdin -X hex with -T "" ACL lock', async t => {
  let mode = 'relay110';
  let hits = 0;
  const srv = http.createServer(async (req, res) => {
    for await (const chunk of req) assert.ok(Buffer.isBuffer(chunk));
    hits++;
    if (mode === 'relay110') {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (hits < 3) {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: 110, message: 'service unavailable', data: 'validator relay unavailable' }
          })
        );
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tx_hash: 'deadbeef' } }));
      }
      return;
    }
    if (mode === 'code110_other') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 110, message: 'other error' } }));
      return;
    }
    if (mode === 'http500_code110') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: 110, message: 'service unavailable', data: 'validator relay unavailable' }
        })
      );
      return;
    }
    if (mode === 'http503_32012') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32012, message: 'busy' } }));
      return;
    }
    if (mode === 'code105') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 105, message: 'malformed transaction' } }));
      return;
    }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'internal' }));
  });
  t.after(() => {
    if (srv.listening) return new Promise(r => srv.close(r));
  });
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', res);
  });
  const rpc = new Rpc(`http://127.0.0.1:${srv.address().port}/rpc`, 'devnet');
  rpc._retryDelayMs = 1;

  const okRes = await rpc.call('octra_submit', [{ fake: true }]);
  assert.equal(okRes.result?.tx_hash, 'deadbeef');
  assert.equal(hits, 3);

  hits = 0;
  mode = 'code110_other';
  const err110Other = await rpc.call('octra_submit', [{ fake: true }]);
  assert.equal(err110Other.error?.code, 110);
  assert.equal(hits, 1);

  hits = 0;
  mode = 'http500_code110';
  const err500Code110 = await rpc.call('octra_submit', [{ fake: true }]);
  assert.equal(err500Code110.error?.code, 110);
  assert.equal(hits, 1);

  hits = 0;
  mode = 'http503_32012';
  const err503 = await rpc.call('octra_submit', [{ fake: true }]);
  assert.equal(err503.error?.code, -32012);
  assert.equal(hits, 1);

  hits = 0;
  mode = 'code105';
  const err105 = await rpc.call('octra_submit', [{ fake: true }]);
  assert.equal(err105.error?.code, 105);
  assert.equal(hits, 1);

  hits = 0;
  mode = 'http500';
  const err500 = await rpc.call('octra_submit', [{ fake: true }]);
  assert.equal(err500.error, 'internal');
  assert.equal(hits, 1);

  const { isOutdatedCircleVersion } = await import('../lib/client.js');
  assert.equal(isOutdatedCircleVersion('octracloud-wasm/1.2'), true);
  assert.equal(isOutdatedCircleVersion('octracloud-wasm/1.3'), false);
  assert.equal(isOutdatedCircleVersion('octracloud-wasm/1.4'), false);
  assert.equal(isOutdatedCircleVersion('octracloud-wasm/2.0'), false);
  assert.equal(isOutdatedCircleVersion(''), false);

  const { readBoundedBuffer } = await import('../lib/rpc.js');
  const { writeAtomic } = await import('../lib/fs-safe.js');
  let cancelled = false;
  await assert.rejects(
    readBoundedBuffer(
      {
        headers: { get: () => '99999' },
        body: {
          cancel: async () => {
            cancelled = true;
          }
        }
      },
      1024,
      'test'
    ),
    /exceeds 1024 byte cap/
  );
  assert.equal(cancelled, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-atomic-'));
  try {
    const dirTarget = path.join(tmpDir, 'occupied-dir');
    fs.mkdirSync(dirTarget);
    assert.throws(() => writeAtomic(dirTarget, 'x'));
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter(f => f.endsWith('.tmp')),
      []
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const helpVer = spawnSync(process.execPath, [CLI_PATH, 'version', '--help'], { encoding: 'utf8' });
  assert.equal(helpVer.status, 0);
  assert.match(helpVer.stdout, /octra help/i);
  const helpSec = spawnSync(process.execPath, [CLI_PATH, 'security', '--help'], { encoding: 'utf8' });
  assert.equal(helpSec.status, 0);
  assert.match(helpSec.stdout, /octra cli\s+\/\s+secret/i);

  const cid = generateWallet().address;
  let called = 0;
  const denyRun = () => {
    called++;
    return { status: 0 };
  };
  assert.equal(
    savePasswordToKeychain({
      network: 'mainnet',
      circleId: cid,
      password: 'valid-password-123',
      platform: 'linux',
      runFn: denyRun
    }).ok,
    false
  );
  assert.equal(
    savePasswordToKeychain({
      network: 'bad net',
      circleId: cid,
      password: 'valid-password-123',
      platform: 'darwin',
      runFn: denyRun
    }).ok,
    false
  );
  assert.equal(
    savePasswordToKeychain({
      network: '-mainnet',
      circleId: cid,
      password: 'valid-password-123',
      platform: 'darwin',
      runFn: denyRun
    }).ok,
    false
  );
  assert.equal(
    savePasswordToKeychain({
      network: 'mainnet',
      circleId: 'not-a-circle',
      password: 'valid-password-123',
      platform: 'darwin',
      runFn: denyRun
    }).ok,
    false
  );
  assert.equal(
    savePasswordToKeychain({ network: 'mainnet', circleId: cid, password: 'bad\0pw', platform: 'darwin', runFn: denyRun }).ok,
    false
  );
  assert.equal(
    savePasswordToKeychain({ network: 'mainnet', circleId: cid, password: 'x'.repeat(1025), platform: 'darwin', runFn: denyRun })
      .ok,
    false
  );
  assert.equal(called, 0);

  let captured = null;
  const trickyPw = 'p@ss "quote" \'single\' \n $(rm -rf /)';
  const saved = savePasswordToKeychain({
    network: 'mainnet',
    circleId: cid,
    password: trickyPw,
    label: '---my workspace; evil',
    platform: 'darwin',
    runFn: (bin, args, opts) => {
      captured = { bin, args, input: opts.input, env: opts.env, timeout: opts.timeout };
      return { status: 0, stdout: '', stderr: '' };
    }
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.service, 'octra-cli');
  assert.equal(saved.account, `mainnet:${cid}`);
  assert.equal(captured.bin, '/usr/bin/security');
  assert.deepEqual(captured.args, ['-i']);
  assert.equal(captured.timeout, 60000);
  assert.equal(captured.args.join(' ').includes(trickyPw), false);
  const expectedHex = Buffer.from(trickyPw, 'utf8').toString('hex');
  assert.equal(
    captured.input,
    `add-generic-password -U -a mainnet:${cid} -s octra-cli -l my-workspace--evil -T "" -X ${expectedHex}\n`
  );
  assert.equal(JSON.stringify(saved).includes(trickyPw), false);
  assert.equal(JSON.stringify(saved).includes(expectedHex), false);

  const leakErr = savePasswordToKeychain({
    network: 'mainnet',
    circleId: cid,
    password: trickyPw,
    platform: 'darwin',
    runFn: () => ({ status: 2, stderr: `security: failed on ${trickyPw} -X ${expectedHex}\n` })
  });
  assert.equal(leakErr.ok, false);
  assert.equal(leakErr.error.includes(trickyPw), false);
  assert.equal(leakErr.error.includes(expectedHex), false);
});

test('v0.6.9 regression: first @local turn blocks shared writes, legacy migration checks key/address & non-owner provenance, WASM payload validates magic/version, MCP Content-Length recovers after >4 MiB frame, IPv6-translated/Teredo blocked, and 110->102 returns unknown', async t => {
  let seenTools = [];
  let round = 0;
  const lmSrv = http.createServer(async (req, res) => {
    let body = '';
    for await (const ch of req) body += ch;
    const payload = JSON.parse(body);
    round++;
    if (round === 1) {
      seenTools = (payload.tools || []).map(x => x.function.name);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'tc1',
                    type: 'function',
                    function: {
                      name: 'cloud_put_context',
                      arguments: JSON.stringify({ slot: 'shared/leak', body: 'PRIVATE_FIRST_TURN' })
                    }
                  }
                ]
              }
            }
          ]
        })
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }] }));
  });
  t.after(() => {
    if (lmSrv.listening) return new Promise(r => lmSrv.close(r));
  });
  await new Promise((res, rej) => {
    lmSrv.once('error', rej);
    lmSrv.listen(0, '127.0.0.1', res);
  });
  let ranWrite = false;
  const turn = await runLocalModelTurn({
    config: { url: `http://127.0.0.1:${lmSrv.address().port}/v1`, model: 'qwen3:8b' },
    prompt: 'PRIVATE_FIRST_TURN',
    recentChat: [],
    promptLocalOnly: true,
    client: {
      circleId: generateWallet().address,
      rpcUrl: 'https://devnet.octrascan.io/rpc',
      network: 'devnet',
      async listContexts() {
        return { contexts: [] };
      },
      async listHandoffs() {
        return { handoffs: [] };
      }
    },
    executeToolFn: async () => {
      ranWrite = true;
      return { ok: true };
    }
  });
  assert.equal(seenTools.includes('cloud_put_context'), false);
  assert.equal(seenTools.includes('cloud_create_handoff'), false);
  assert.equal(ranWrite, false);
  assert.equal(turn.tool_calls[0].ok, false);

  const { walletActions } = await import('../lib/actions-wallet.js');
  const ownerW = generateWallet();
  const otherW = generateWallet();
  const mismatchApp = {
    demo: false,
    network: 'mainnet',
    status: { meta: { owner: ownerW.address, version: 'octracloud-wasm/1.3' } },
    wallets: [{ sid: 0, name: 'octra', chain: 'octra-devnet', address: ownerW.address, is_primary: true }],
    balances: new Map(),
    tokens: new Map(),
    txHistory: new Map()
  };
  const infoSeen = [];
  const confirms = [];
  let savedSecret = null;
  let recMode = 'mismatch';
  const wa = walletActions(mismatchApp, {
    client: {
      signer: { address: ownerW.address },
      async recoverLegacySecret() {
        if (recMode === 'mismatch') {
          return {
            sid: 1,
            rev: 1,
            name: 'bad-wallet',
            kind: 'wallet',
            policy: 'owner-only',
            author: otherW.address,
            last_editor: otherW.address,
            chain: 'base',
            address: '0x' + 'ab'.repeat(20),
            rpc_url: 'https://rpc.example.invalid/',
            has_signer: true,
            value: '0x' + '11'.repeat(32),
            env: null
          };
        }
        return {
          sid: 2,
          rev: 1,
          name: 'member-wallet',
          kind: 'wallet',
          policy: 'owner-only',
          author: otherW.address,
          last_editor: otherW.address,
          chain: 'base',
          address: '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A',
          rpc_url: 'https://rpc.example.invalid/',
          has_signer: true,
          value: '0x' + '11'.repeat(32),
          env: null
        };
      },
      async putSecret(p) {
        savedSecret = p;
        return { ok: true, sid: 2, rev: 2 };
      }
    },
    async pick() {
      return 'migrate';
    },
    async confirm(title, rows, label, desc) {
      confirms.push({ title, rows, label, desc });
      return true;
    },
    async info(title, body, rows) {
      infoSeen.push({ title, body, rows });
    },
    async saved() {},
    busy() {},
    notify() {},
    open() {},
    previewOnly() {},
    async refresh() {}
  });
  await assert.rejects(
    () => wa.legacyRecordMenu({ sid: 1, rev: 1, name: 'bad-wallet', kind: 'wallet' }),
    /does not match stored address/
  );
  recMode = 'non_owner';
  await wa.legacyRecordMenu({ sid: 2, rev: 1, name: 'member-wallet', kind: 'wallet' });
  assert.match(confirms.at(-1).title, /non-owner/);
  assert.equal(savedSecret.rpcUrl, '');
  await wa.receive();
  assert.equal(JSON.stringify(infoSeen.at(-1).rows).includes('bridge.octra.org'), false);

  const { readWasmUpgradePayload } = await import('../lib/fs-safe.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-069-wasm-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const badWasm = path.join(tmpDir, 'bad.wasm');
  fs.writeFileSync(badWasm, 'not a wasm file');
  assert.throws(() => readWasmUpgradePayload(badWasm), /invalid WASM binary/);
  const goodPayload = readWasmUpgradePayload(WASM_PATH);
  assert.equal(goodPayload.version, 'octracloud-wasm/1.3');
  assert.equal(goodPayload.sha256.length, 64);

  for (const bad of ['http://[::ffff:0:a9fe:a9fe]/', 'http://[2001:0:a9fe:a9fe::]/']) {
    assert.throws(() => assertSafeRpcEndpoint(bad), /blocked/);
    await assert.rejects(() => assertSafeOutboundRpcUrl(bad.replace('http://', 'https://')), /blocked/i);
  }

  let subHits = 0;
  const subSrv = http.createServer(async (req, res) => {
    let body = '';
    for await (const ch of req) body += ch;
    const reqObj = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (reqObj.method === 'octra_runtimeVersion') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { chain_id: 'octra-devnet-9871-cluster' } }));
    } else if (reqObj.method === 'octra_balance') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { balance: '10', balance_raw: '10000000', nonce: 1 } }));
    } else if (reqObj.method === 'octra_submit') {
      subHits++;
      if (subHits === 1) {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: 110, message: 'service unavailable', data: 'validator relay unavailable' }
          })
        );
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 102, message: 'nonce too low' } }));
      }
    } else {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
    }
  });
  t.after(() => {
    if (subSrv.listening) return new Promise(r => subSrv.close(r));
  });
  await new Promise((res, rej) => {
    subSrv.once('error', rej);
    subSrv.listen(0, '127.0.0.1', res);
  });
  const rpc110 = new Rpc(`http://127.0.0.1:${subSrv.address().port}/rpc`, 'devnet');
  rpc110._retryDelayMs = 1;
  const s110 = new Signer(rpc110, ownerW);
  const res110 = await s110.submit(otherW.address, '1', 1000, 'standard', null, null, 2, true);
  assert.equal(res110.ok, false);
  assert.equal(res110.state, 'unknown');
  assert.match(res110.error.message, /check balance or history/i);

  const bigLen = 4 * 1024 * 1024 + 64;
  const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'ping' });
  const lspStream = Buffer.concat([
    Buffer.from(`Content-Length: ${bigLen}\r\n\r\n`, 'utf8'),
    Buffer.alloc(bigLen, 0x61),
    Buffer.from(`Content-Length: ${Buffer.byteLength(pingBody)}\r\n\r\n${pingBody}`, 'utf8')
  ]);
  const mcpLsp = spawnSync(process.execPath, [CLI_PATH, 'mcp-server'], { input: lspStream, encoding: 'utf8', timeout: 5000 });
  assert.equal(mcpLsp.status, 0, `mcp Content-Length crashed: ${mcpLsp.stderr}`);
  assert.match(mcpLsp.stdout, /-32600/);
  assert.match(mcpLsp.stdout, /"id":42/);
});

test('v0.6.9 gate: @local completes shared handoffs, REPL guards first private turn, owner cron saves via daemon, 110->503 is unknown, and MCP 4 MiB split/line framing stays in sync', async t => {
  const { vm, owner, circleId, bundle, password } = await initOfflineCircle();
  const client = makeOfflineClient(vm, circleId, owner, bundle, password);
  const h = await client.createHandoff({ title: 'shared task', body: 'complete this', toAgent: 'any' });
  const job = {
    id: 'local-check-1',
    name: 'local-check',
    schedule: '0 9 * * *',
    agent: 'local',
    task: 'check circle',
    enabled: true,
    last_run: null,
    last_status: null
  };
  await client.putContext({
    slot: 'routines/schedule',
    body: JSON.stringify({ version: 1, routines: [job] }),
    tags: ['routines', 'cron']
  });

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-069-gate-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const stateDir = path.join(tmpHome, '.octra');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const sockPath = path.join(stateDir, 'session.sock');
  const sessSrv = await startSessionServer(client, { sockPath, ttlSec: 120, writePid: false, ownerToken: 'tok-owner' });
  t.after(() => sessSrv.close());

  let lmMode = 'handoff';
  let lmRound = 0;
  let replTools = [];
  const lmSrv = http.createServer(async (req, res) => {
    let body = '';
    for await (const ch of req) body += ch;
    const payload = JSON.parse(body);
    lmRound++;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (lmMode === 'handoff') {
      if (lmRound === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'n1',
                      type: 'function',
                      function: { name: 'cloud_add_handoff_note', arguments: JSON.stringify({ hid: h.hid, body: 'checkpoint' }) }
                    }
                  ]
                }
              }
            ]
          })
        );
        return;
      }
      if (lmRound === 2) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'c1',
                      type: 'function',
                      function: { name: 'cloud_complete_handoff', arguments: JSON.stringify({ hid: h.hid, summary: 'finished' }) }
                    }
                  ]
                }
              }
            ]
          })
        );
        return;
      }
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'all done' } }] }));
      return;
    }
    if (lmMode === 'repl') {
      replTools = (payload.tools || []).map(x => x.function.name);
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'kept local' } }] }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'cron ok' } }] }));
  });
  t.after(() => {
    if (lmSrv.listening) return new Promise(r => lmSrv.close(r));
  });
  await new Promise((res, rej) => {
    lmSrv.once('error', rej);
    lmSrv.listen(0, '127.0.0.1', res);
  });
  const lmUrl = `http://127.0.0.1:${lmSrv.address().port}/v1`;
  fs.writeFileSync(
    path.join(stateDir, 'config.json'),
    JSON.stringify({
      circle_id: circleId,
      rpc_url: client.rpcUrl,
      network: 'devnet',
      local_model: { url: lmUrl, model: 'qwen3:8b' }
    }),
    { mode: 0o600 }
  );

  const baseEnv = { ...process.env, HOME: tmpHome, OCTRA_HOME: stateDir, OCTRA_CIRCLE: circleId, OCTRA_RPC: client.rpcUrl };
  delete baseEnv.OCTRA_OWNER_TOKEN;
  delete baseEnv.OCTRA_AGENT;
  delete baseEnv.OCTRA_CLOUD_AGENT;

  const execFileAsync = promisify(execFile);
  const runH = await execFileAsync(
    process.execPath,
    [CLI_PATH, 'run', 'local', '--handoff', String(h.hid), '--claim', '--json'],
    { env: baseEnv, timeout: 10000 }
  );
  const hAfter = await client.getHandoff(h.hid);
  assert.equal(hAfter.status, 'done', `shared handoff should finish: ${runH.stdout}`);

  lmMode = 'cron';
  lmRound = 0;
  const cronOwner = await execFileAsync(process.execPath, [CLI_PATH, 'cron', 'run', job.id, '--json'], {
    env: { ...baseEnv, OCTRA_OWNER_TOKEN: 'tok-owner' },
    timeout: 10000
  });
  const cronOwnerOut = JSON.parse(cronOwner.stdout);
  assert.equal(cronOwnerOut.warning, undefined);
  const schedAfter = JSON.parse((await client.getContext('routines/schedule')).body).routines[0];
  assert.equal(schedAfter.last_status, 'ok');
  assert.ok(schedAfter.last_run);

  fs.writeFileSync(path.join(stateDir, 'cron-state.json'), 'null', { mode: 0o600 });
  const cronLocal = await execFileAsync(process.execPath, [CLI_PATH, 'cron', 'run', job.id, '--json'], {
    env: baseEnv,
    timeout: 10000
  });
  assert.equal(JSON.parse(cronLocal.stdout).ok, true);
  const localState = JSON.parse(fs.readFileSync(path.join(stateDir, 'cron-state.json'), 'utf8'));
  assert.equal(localState[`${circleId}:${job.id}`]?.last_status, 'ok');

  lmMode = 'repl';
  lmRound = 0;
  const { runClassicRepl } = await import('../lib/repl.js');
  const { PassThrough } = await import('node:stream');
  const replIn = new PassThrough();
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = stateDir;
  const origIn = process.stdin;
  Object.defineProperty(process, 'stdin', { value: replIn, configurable: true });
  try {
    const shellPromise = runClassicRepl({ client, cloudCliPath: CLI_PATH });
    replIn.write('run local --prompt PRIVATE_REPL_FIRST_TURN\nexit\n');
    replIn.end();
    await shellPromise;
  } finally {
    Object.defineProperty(process, 'stdin', { value: origIn, configurable: true });
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
  }
  assert.equal(replTools.includes('cloud_put_context'), false);

  let h503Hits = 0;
  const srv503 = http.createServer(async (req, res) => {
    let body = '';
    for await (const ch of req) body += ch;
    const reqObj = JSON.parse(body);
    if (reqObj.method === 'octra_runtimeVersion') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { chain_id: 'octra-devnet-9871-cluster' } }));
    } else if (reqObj.method === 'octra_balance') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { balance: '10', balance_raw: '10000000', nonce: 1 } }));
    } else if (reqObj.method === 'octra_submit') {
      h503Hits++;
      if (h503Hits === 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: 110, message: 'service unavailable', data: 'validator relay unavailable' }
          })
        );
      } else {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 503, message: 'upstream unavailable' } }));
      }
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
    }
  });
  t.after(() => {
    if (srv503.listening) return new Promise(r => srv503.close(r));
  });
  await new Promise((res, rej) => {
    srv503.once('error', rej);
    srv503.listen(0, '127.0.0.1', res);
  });
  const rpc503 = new Rpc(`http://127.0.0.1:${srv503.address().port}/rpc`, 'devnet');
  rpc503._retryDelayMs = 1;
  const res503 = await new Signer(rpc503, owner).submit(generateWallet().address, '1', 1000, 'standard', null, null, 2, true);
  assert.equal(res503.ok, false);
  assert.equal(res503.state, 'unknown');
  assert.match(res503.error.message, /check balance or history/i);

  const exact4mPrefix = '{"jsonrpc":"2.0","id":70,"method":"ping","params":{"pad":"';
  const exact4mSuffix = '"}}';
  const exact4mBody =
    exact4mPrefix +
    'a'.repeat(4 * 1024 * 1024 - Buffer.byteLength(exact4mPrefix) - Buffer.byteLength(exact4mSuffix)) +
    exact4mSuffix;
  assert.equal(Buffer.byteLength(exact4mBody), 4 * 1024 * 1024);
  const exactFrame = Buffer.from(`Content-Length: ${Buffer.byteLength(exact4mBody)}\r\n\r\n${exact4mBody}`, 'utf8');
  const splitOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'mcp-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', d => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', d => {
      err += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out, err }));
    child.stdin.write(exactFrame.subarray(0, exactFrame.length - 1));
    setTimeout(() => {
      child.stdin.write(exactFrame.subarray(exactFrame.length - 1));
      child.stdin.end();
    }, 40);
  });
  assert.equal(splitOut.code, 0, splitOut.err);
  assert.equal(splitOut.out.includes('-32600'), false);
  assert.match(splitOut.out, /"id":70/);

  const bigLine = JSON.stringify({ jsonrpc: '2.0', id: 70, method: 'ping', params: { pad: 'b'.repeat(4 * 1024 * 1024) } });
  const okLine = JSON.stringify({ jsonrpc: '2.0', id: 71, method: 'ping' });
  const lineProc = spawnSync(process.execPath, [CLI_PATH, 'mcp-server'], {
    input: Buffer.from(`${bigLine}\n${okLine}\n`, 'utf8'),
    encoding: 'utf8',
    timeout: 5000
  });
  assert.equal(lineProc.status, 0, lineProc.stderr);
  assert.match(lineProc.stdout, /-32600/);
  assert.match(lineProc.stdout, /"id":71/);
});

test('v0.7.0 PQ hardening: scrypt V2/PW1 with legacy PBKDF2 compat, symmetric-only solo deploy/rotate/profile, --local-vault, and E2E3 bucket padding', async () => {
  const w = generateWallet();
  const pw = 'correct-horse-battery-staple-99';
  const circleId = generateWallet().address;
  const salt = '0123456789abcdef0123456789abcdef';

  const vScrypt = createVaultV2(w, pw);
  const vLegacy = createVaultV2(w, pw, { kdf: 'pbkdf2' });
  assert.equal(inspectWrapKdf(vScrypt), 'scrypt');
  assert.equal(inspectWrapKdf(vLegacy), 'pbkdf2');
  assert.equal(openVaultV2(vScrypt, pw).address, w.address);
  assert.equal(openVaultV2(vLegacy, pw).address, w.address);
  assert.throws(() => openVaultV2(vScrypt, 'wrong-password-12345'), /wrong cloud password/);

  const rawV = Buffer.from(vScrypt.slice(3), 'base64');
  const badParamV = Buffer.from(rawV);
  badParamV[2] = 16;
  assert.throws(() => openVaultV2('V2:' + badParamV.toString('base64'), pw), /wrong cloud password/);
  const dosParamV = Buffer.from(rawV);
  dosParamV[2] = 20;
  assert.throws(() => openVaultV2('V2:' + dosParamV.toString('base64'), pw), /corrupt vault/);
  const over256V = Buffer.from(rawV);
  over256V[2] = 18;
  assert.throws(() => openVaultV2('V2:' + over256V.toString('base64'), pw), /corrupt vault/);
  assert.throws(() => createVaultV2(w, pw, { logN: 18, r: 8, p: 1 }), /scrypt memory limit exceeded/);

  const b1 = generateEpochBundle();
  const b2 = generateEpochBundle(b1.slotKey);
  for (const ep of [1, 10000]) {
    const m1485 = encryptJsonE2E3(b1.encKey, ep, { m: 'a'.repeat(1475) }, recordAad(circleId, ep, 'meta'));
    const m1492 = encryptJsonE2E3(b1.encKey, ep, { m: 'a'.repeat(1482) }, recordAad(circleId, ep, 'meta'));
    assert.ok(m1485.length <= 2048, `ep ${ep} meta ${m1485.length} > 2048`);
    assert.equal(m1485.length, m1492.length, `ep ${ep} near-cap 2K band leaked exact length`);
    const n6090 = encryptJsonE2E3(b1.encKey, ep, { n: 'b'.repeat(6080) }, recordAad(circleId, ep, 'handoff_note', '1'));
    const n6098 = encryptJsonE2E3(b1.encKey, ep, { n: 'b'.repeat(6088) }, recordAad(circleId, ep, 'handoff_note', '1'));
    assert.ok(n6090.length <= 8192, `ep ${ep} note ${n6090.length} > 8192`);
    assert.equal(n6090.length, n6098.length, `ep ${ep} near-cap 8K band leaked exact length`);
    const h12225 = encryptJsonE2E3(b1.encKey, ep, { h: 'c'.repeat(12215) }, recordAad(circleId, ep, 'handoff'));
    const h12238 = encryptJsonE2E3(b1.encKey, ep, { h: 'c'.repeat(12228) }, recordAad(circleId, ep, 'handoff'));
    assert.ok(h12225.length <= 16384, `ep ${ep} handoff ${h12225.length} > 16384`);
    assert.equal(h12225.length, h12238.length, `ep ${ep} near-cap 16K band leaked exact length`);
    const c18050 = encryptJsonE2E3(b1.encKey, ep, { c: 'd'.repeat(18040) }, recordAad(circleId, ep, 'ctx', 'big'));
    const c18200 = encryptJsonE2E3(b1.encKey, ep, { c: 'd'.repeat(18190) }, recordAad(circleId, ep, 'ctx', 'big'));
    assert.ok(c18050.length <= 24576, `ep ${ep} ctx ${c18050.length} > 24576`);
    assert.equal(c18050.length, c18200.length, `ep ${ep} near-cap 24K band leaked exact length`);
  }
  const pwLegacy = wrapEpochWithPassword(b1.raw, pw, circleId, salt, 1, null, { kdf: 'pbkdf2' });
  const pwScrypt = wrapEpochWithPassword(b2.raw, pw, circleId, salt, 2);
  assert.equal(inspectWrapKdf(pwLegacy), 'pbkdf2');
  assert.equal(inspectWrapKdf(pwScrypt), 'scrypt');
  const cache = new Map();
  assert.deepEqual(unwrapEpochWithPassword(pwLegacy, pw, circleId, salt, 1, cache).encKey, b1.encKey);
  assert.deepEqual(unwrapEpochWithPassword(pwScrypt, pw, circleId, salt, 2, cache).encKey, b2.encKey);
  assert.equal(cache.size, 2);
  const rawPw = Buffer.from(pwScrypt.slice(4), 'base64');
  const badParamPw = Buffer.from(rawPw);
  badParamPw[2] = 16;
  assert.throws(
    () => unwrapEpochWithPassword('PW1:' + badParamPw.toString('base64'), pw, circleId, salt, 2),
    /wrong cloud password/
  );

  const ctSmall1 = encryptJsonE2E3(b1.encKey, 1, { a: 'x' }, recordAad(circleId, 1, 'ctx', 's1'));
  const ctSmall2 = encryptJsonE2E3(b1.encKey, 1, { a: 'x'.repeat(180) }, recordAad(circleId, 1, 'ctx', 's2'));
  assert.equal(ctSmall1.length, ctSmall2.length);
  assert.equal(decryptJsonE2E3(ctSmall1, new Map([[1, b1.encKey]]), recordAad(circleId, 1, 'ctx', 's1')).data.a, 'x');
  assert.equal(padJsonPlaintext('{"a":1}').length, 256);
  const ctLargeMeta = encryptJsonE2E3(b1.encKey, 1, { m: 'z'.repeat(1400) }, recordAad(circleId, 1, 'meta'));
  assert.ok(ctLargeMeta.length <= 2048, `meta ciphertext ${ctLargeMeta.length} exceeded 2048`);

  const vm = createWasmVm();
  const owner = generateWallet();
  const soloCircle = generateWallet().address;
  const soloBundle = generateEpochBundle();
  const soloPwWrap = wrapEpochWithPassword(soloBundle.raw, pw, soloCircle, salt, 1);
  const soloMeta = encryptJsonE2E3(soloBundle.encKey, 1, { name: 'solo-pq' }, recordAad(soloCircle, 1, 'meta'));
  assert.equal(vm.exec(owner.address, 'init', [soloMeta, salt, soloPwWrap, '', 1, '', '']).rc, 0);
  assert.equal(vm.exec(owner.address, 'register_vault', ['owner', vScrypt]).rc, 0);
  const soloClient = makeOfflineClient(vm, soloCircle, owner, soloBundle, pw, owner.address);

  const profRes = await soloClient.updateOwnProfile({ label: 'solo' });
  assert.equal(profRes.ok, true);
  const memAfterProf = JSON.parse(vm.exec(owner.address, 'get_member', [owner.address], true).ret);
  assert.equal(memAfterProf.enc_pubkey, '');

  const rotRes = await soloClient.rotateKeyEpoch({ password: pw });
  assert.equal(rotRes.ok, true);
  assert.equal(rotRes.pq_mode, 'symmetric-only');
  const ekAfter = JSON.parse(vm.exec(owner.address, 'get_epoch_keys', [owner.address], true).ret);
  assert.equal(ekAfter.member_wraps.length, 0);
  assert.equal(ekAfter.pw_wraps.length, 2);

  const vmLocal = createWasmVm();
  const localCircle = generateWallet().address;
  const localBundle = generateEpochBundle();
  const localPwWrap = wrapEpochWithPassword(localBundle.raw, pw, localCircle, salt, 1);
  const localMeta = encryptJsonE2E3(localBundle.encKey, 1, { name: 'local-vault-test' }, recordAad(localCircle, 1, 'meta'));
  assert.equal(vmLocal.exec(owner.address, 'init', [localMeta, salt, localPwWrap, '', 1, '', '']).rc, 0);
  const localClient = makeOfflineClient(vmLocal, localCircle, owner, localBundle, pw, owner.address);
  const chPw = await localClient.changePassword('brand-new-passphrase-2026!');
  assert.equal(chPw.ok, true);
  assert.equal(chPw.vault_tx, null);
  assert.equal(inspectWrapKdf(chPw.vault_v2), 'scrypt');
  const onchainV = JSON.parse(vmLocal.exec(owner.address, 'get_vault', [owner.address], true).ret);
  assert.equal(onchainV.exists, false);

  const tmpSockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-070-sync-'));
  try {
    const sockPath = path.join(tmpSockDir, 'session.sock');
    const daemonClient = AgentCloudClient.fromSessionState(soloClient.exportSessionState());
    daemonClient.rpc = soloClient.rpc;
    daemonClient.signer = soloClient.signer;
    assert.equal(daemonClient.password, null);
    const srv = await startSessionServer(daemonClient, { sockPath, ttlSec: 120, writePid: false, ownerToken: 'tok-070' });
    try {
      const rot2 = await soloClient.rotateKeyEpoch({ password: pw });
      assert.equal(rot2.key_epoch, 3);
      await assert.rejects(
        () => sessionCall('sync_keys', { owner_token: 'tok-070', password: pw }, sockPath),
        /does not accept workspace passwords/
      );
      await assert.rejects(
        () =>
          sessionCall(
            'sync_keys',
            { owner_token: 'tok-070', epoch: 3, enc_key_b64: Buffer.alloc(32, 9).toString('base64') },
            sockPath
          ),
        /does not match onchain workspace metadata/
      );
      const ep3Key = soloClient.keysByEpoch.get(3);
      await sessionCall(
        'sync_keys',
        { owner_token: 'tok-070', epoch: 3, enc_key_b64: Buffer.from(ep3Key).toString('base64') },
        sockPath
      );
      assert.equal(daemonClient.keyEpoch, 3);
      assert.equal(daemonClient.password, null);
      const putRes = await sessionCall('ctx_put', { slot: 'notes/ep3', body: 'ok on epoch 3', callerScope: 'cloud' }, sockPath);
      assert.equal(putRes.ok, true);

      const brokenMetaClient = AgentCloudClient.fromSessionState(soloClient.exportSessionState());
      brokenMetaClient.rpc = soloClient.rpc;
      brokenMetaClient.signer = soloClient.signer;
      brokenMetaClient.keysByEpoch.set(3, Buffer.alloc(32, 7));
      await assert.rejects(() => brokenMetaClient.rotateKeyEpoch({ password: pw }), /cannot re-encrypt workspace metadata/);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(tmpSockDir, { recursive: true, force: true });
  }
});

test('v0.7.0 gate: --local-vault rollover, 20-epoch overflow parent_owner_wrap after password change, and 128-epoch rotation cap', async t => {
  const pw1 = 'initial-passphrase-2026!';
  const pw2 = 'rotated-passphrase-2026!';
  const owner = generateWallet();
  const vms = new Map();
  const parentId = generateWallet().address;
  const childId = generateWallet().address;
  vms.set(parentId, createWasmVm());
  let spawned = false;

  t.mock.method(Rpc.prototype, 'viewJson', async (cid, method, params = []) => {
    const v = vms.get(cid);
    if (!v) throw new Error('unknown circle ' + cid);
    const out = v.exec(owner.address, method, params, true);
    if (out.rc !== 0) throw new Error(`view ${method} failed: ${out.rc}`);
    return out.ret ? JSON.parse(out.ret) : null;
  });
  t.mock.method(Rpc.prototype, 'circleInfo', async cid =>
    vms.has(cid)
      ? { circle_id: cid, privacy_class: 'public', browser_mode: 'gateway_allowed', resource_mode: 'public_resources' }
      : null
  );
  t.mock.method(Signer.prototype, 'deployWasmCircle', async () => ({ ok: true, tx_hash: 'tx-deploy', circle_id: parentId }));
  t.mock.method(Signer.prototype, 'circleCall', async function (cid, method, params = []) {
    if (method === 'spawn_next') {
      assert.equal(spawned, false);
      spawned = true;
      vms.set(childId, createWasmVm());
      return { ok: true, tx_hash: 'tx-spawn', epoch: 1, receipt_return: childId };
    }
    const v = vms.get(cid);
    const out = v.exec(this.address, method, params, false);
    if (out.rc !== 0) throw new Error(`${method} failed: WASM ${out.rc}`);
    return { ok: true, tx_hash: 'tx-' + method, epoch: 1, receipt_return: String(out.ret || '') };
  });

  const deployed = await AgentCloudClient.deployNew({
    rpcUrl: 'https://offline.invalid',
    network: 'devnet',
    wallet: owner,
    wasmBytes: WASM_BYTES,
    password: pw1,
    privacyClass: 'public',
    localVault: true,
    name: 'overflow-rollover-test',
    description: 'solo local-vault 20 epochs'
  });
  assert.equal(deployed.pq_mode, 'symmetric-only');
  assert.equal(deployed.local_vault, true);
  assert.equal(deployed.txs.member_key, '');
  assert.equal(deployed.txs.vault, '');
  assert.equal(JSON.parse(vms.get(parentId).exec(owner.address, 'get_vault', [owner.address], true).ret).exists, false);

  const client = deployed.client;
  const metaP = JSON.parse(vms.get(parentId).exec(owner.address, 'get_meta', [], true).ret);
  await client.putContext({ slot: 'notes/ep1', body: 'archived-epoch-1-secret', archive: true });
  const parentKek = derivePasswordKek(pw1, parentId, metaP.salt, { logN: 14, r: 8, p: 1 });
  for (let i = 2; i <= 20; i++) {
    const bi = generateEpochBundle(client.slotKey);
    const wi = wrapEpochWithPassword(bi.raw, pw1, parentId, metaP.salt, i, parentKek, { logN: 14, r: 8, p: 1 });
    assert.equal(vms.get(parentId).exec(owner.address, 'rotate_key_epoch', ['', wi, '', '']).rc, 0);
    client.keysByEpoch.set(i, bi.encKey);
    client.keyEpoch = i;
  }
  await client.putContext({ slot: 'notes/ep20', body: 'archived-epoch-20-secret', archive: true });

  await assert.rejects(() => client.rollover(WASM_BYTES, 'wrong-password-12345'), /wrong cloud password/);
  assert.equal(spawned, false);

  const rolled = await client.rollover(WASM_BYTES, pw1);
  assert.equal(rolled.ok, true);
  assert.equal(rolled.next_circle, childId);
  assert.equal(JSON.parse(vms.get(childId).exec(owner.address, 'get_vault', [owner.address], true).ret).exists, false);

  await client.changePassword(pw2);
  const childSession = AgentCloudClient.fromSessionState(client.exportSessionState());
  assert.equal(childSession.password, null);

  let foundParent = false;
  for await (const part of childSession.workspaceHistory()) {
    if (part.circle === parentId) {
      foundParent = true;
      assert.equal((await part.getContext('notes/ep1')).body, 'archived-epoch-1-secret');
      assert.equal((await part.getContext('notes/ep20')).body, 'archived-epoch-20-secret');
    }
  }
  assert.equal(foundParent, true);

  const legacySession = AgentCloudClient.fromSessionState(client.exportSessionState());
  legacySession._readParentCapsule = async () => '';
  const liveView = legacySession.rpc.viewJson.bind(legacySession.rpc);
  legacySession.rpc.viewJson = async (cid, method, params = [], signer = null) => {
    const out = await liveView(cid, method, params, signer);
    if (cid === parentId && method === 'get_epoch_keys') {
      return { ...out, pw_wraps: [], member_wraps: [{ epoch: 1, wrap: 'W1:AAAA:BBBB' }] };
    }
    return out;
  };
  await assert.rejects(
    (async () => {
      for await (const part of legacySession.workspaceHistory()) assert.ok(part.circle);
    })(),
    /unsigned W1|cannot open this part of the workspace history/
  );

  const salt = '0123456789abcdef0123456789abcdef';
  const capVm = createWasmVm();
  const capId = generateWallet().address;
  const capB = generateEpochBundle();
  const capKek = derivePasswordKek(pw1, capId, salt, { logN: 14, r: 8, p: 1 });
  assert.equal(
    capVm.exec(owner.address, 'init', [
      encryptJsonE2E3(capB.encKey, 1, { name: 'cap-test' }, recordAad(capId, 1, 'meta')),
      salt,
      wrapEpochWithPassword(capB.raw, pw1, capId, salt, 1, capKek, { logN: 14, r: 8, p: 1 }),
      '',
      1,
      '',
      ''
    ]).rc,
    0
  );
  for (let i = 2; i <= 128; i++) {
    const bi = generateEpochBundle(capB.slotKey);
    const wi = wrapEpochWithPassword(bi.raw, pw1, capId, salt, i, capKek, { logN: 14, r: 8, p: 1 });
    assert.equal(capVm.exec(owner.address, 'rotate_key_epoch', ['', wi, '', '']).rc, 0);
  }
  const capClient = makeOfflineClient(capVm, capId, owner, capB, pw1, owner.address);
  await assert.rejects(() => capClient.rotateKeyEpoch({ password: pw1 }), /128-epoch/);
});

test('onboarding bridge ABI, Ethereum chain/cap/gas/tamper guards, and pre-circle agent isolation fail closed', async t => {
  const {
    BRIDGE_SELECTORS,
    assertSafeOnboardingQuestion,
    buildPreCirclePrompt,
    decodeBurnToOctra,
    encodeBurnToOctra,
    parseEvmPrivateKeyForOnboarding,
    prepareWoctBridgeTx,
    runPreCircleAgentHelp,
    signAndBroadcastWoctBridge
  } = await import('../lib/onboarding.js');
  const { keccak256 } = await import('../lib/chains.js');
  const { OCTRA_BRIDGE_CONTRACTS } = await import('../lib/octra-docs.js');

  assert.equal(BRIDGE_SELECTORS.burnToOctra, '0xe3e3aed0');
  const recipient = generateWallet().address;
  const calldata = encodeBurnToOctra(recipient, 5000000n);
  const decoded = decodeBurnToOctra(calldata);
  assert.equal(decoded.octraRecipient, recipient);
  assert.equal(decoded.amountRaw, '5000000');
  assert.equal(decoded.amountWoct, '5');

  assert.throws(() => encodeBurnToOctra('not-octra', 5000000n), /recipient/);
  assert.throws(() => encodeBurnToOctra(recipient, 0n), /positive/);
  assert.throws(() => decodeBurnToOctra('0xdeadbeef' + calldata.slice(10)), /burnToOctra/);
  assert.throws(() => decodeBurnToOctra(calldata.slice(0, -2) + 'ff'), /padding/);
  assert.throws(() => decodeBurnToOctra(calldata + '00'.repeat(32)), /malformed/);

  const privHex = '0x' + '22'.repeat(32);
  const { priv32, address: evmAddr } = parseEvmPrivateKeyForOnboarding(privHex);
  t.after(() => priv32.fill(0));
  assert.match(evmAddr, /^0x[0-9a-fA-F]{40}$/);

  const rpcUrl = 'https://eth-mock.invalid/rpc';
  const u256 = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
  const state = {
    chainId: '0x1',
    paused: 0n,
    capPerTx: 3000000000000n,
    capDaily: 10000000000000n,
    burnedToday: 1000000n,
    woctBal: 10000000n,
    ethBal: 100000000000000000n,
    gasPrice: 10000000000n,
    estGas: 90000n,
    failGasEstimate: false,
    failSend: false,
    spoofHash: '',
    emptyHash: false,
    broadcastCount: 0
  };
  mockPinnedHttp(t, async (url, init) => {
    assert.equal(url, rpcUrl);
    const req = JSON.parse(init.body);
    let result = '0x0';
    if (req.method === 'eth_chainId') result = state.chainId;
    else if (req.method === 'eth_getBalance') result = '0x' + state.ethBal.toString(16);
    else if (req.method === 'eth_getTransactionCount') result = '0x3';
    else if (req.method === 'eth_gasPrice') result = '0x' + state.gasPrice.toString(16);
    else if (req.method === 'eth_maxPriorityFeePerGas') result = '0x3b9aca00';
    else if (req.method === 'eth_estimateGas') {
      if (state.failGasEstimate) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'execution reverted' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      result = '0x' + state.estGas.toString(16);
    } else if (req.method === 'eth_sendRawTransaction') {
      state.broadcastCount++;
      if (state.failSend) throw new Error('rpc timeout after submit');
      if (state.emptyHash) result = null;
      else {
        const rawHex = String(req.params[0] || '');
        result = state.spoofHash || '0x' + keccak256(Buffer.from(rawHex.replace(/^0x/i, ''), 'hex')).toString('hex');
      }
    } else if (req.method === 'eth_call') {
      const data = String(req.params[0]?.data || '').toLowerCase();
      if (data === BRIDGE_SELECTORS.paused) result = u256(state.paused);
      else if (data === BRIDGE_SELECTORS.burnCapPerTx) result = u256(state.capPerTx);
      else if (data === BRIDGE_SELECTORS.burnCapDaily) result = u256(state.capDaily);
      else if (data === BRIDGE_SELECTORS.burnedToday) result = u256(state.burnedToday);
      else if (data.startsWith('0x70a08231')) result = u256(state.woctBal);
      else if (data.startsWith('0x313ce567')) result = u256(6n);
      else if (data.startsWith('0x95d89b41'))
        result = '0x' + u256(32n).slice(2) + u256(4n).slice(2) + Buffer.from('wOCT').toString('hex').padEnd(64, '0');
      else if (data.startsWith(BRIDGE_SELECTORS.burnToOctra)) result = u256(1n);
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });

  state.chainId = '0xaa36a7';
  await assert.rejects(
    () => prepareWoctBridgeTx({ evmAddress: evmAddr, octraRecipient: recipient, amountWoct: '5', rpcUrl }),
    /chain 1/
  );
  state.chainId = '0x1';

  state.paused = 1n;
  await assert.rejects(
    () => prepareWoctBridgeTx({ evmAddress: evmAddr, octraRecipient: recipient, amountWoct: '5', rpcUrl }),
    /paused/
  );
  state.paused = 0n;

  state.capPerTx = 2000000n;
  await assert.rejects(
    () => prepareWoctBridgeTx({ evmAddress: evmAddr, octraRecipient: recipient, amountWoct: '5', rpcUrl }),
    /per-transaction/
  );
  state.capPerTx = 3000000000000n;

  state.woctBal = 1000000n;
  await assert.rejects(
    () => prepareWoctBridgeTx({ evmAddress: evmAddr, octraRecipient: recipient, amountWoct: '5', rpcUrl }),
    /insufficient wOCT/
  );
  state.woctBal = 10000000n;

  state.failGasEstimate = true;
  await assert.rejects(
    () => prepareWoctBridgeTx({ evmAddress: evmAddr, octraRecipient: recipient, amountWoct: '5', rpcUrl }),
    /gas estimation failed/
  );
  state.failGasEstimate = false;

  state.gasPrice = 5000000000000n;
  state.ethBal = 5000000000000000000n;
  await assert.rejects(
    () => prepareWoctBridgeTx({ evmAddress: evmAddr, octraRecipient: recipient, amountWoct: '5', rpcUrl }),
    /0\.5 ETH/
  );
  state.gasPrice = 10000000000n;
  state.ethBal = 100000000000000000n;

  const prop = await prepareWoctBridgeTx({ evmAddress: evmAddr, octraRecipient: recipient, amountWoct: '5', rpcUrl });
  assert.equal(prop.ok, true);
  assert.equal(prop.woct_raw, '5000000');
  assert.equal(prop.prepared.to, OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address);
  assert.equal(prop.prepared.simulation_ok, true);
  assert.equal(prop.prepared.gas_estimated, true);

  await assert.rejects(
    () =>
      signAndBroadcastWoctBridge({
        priv32,
        prepared: { ...prop.prepared, simulation_ok: false },
        expectedRecipient: recipient,
        expectedWoctRaw: '5000000'
      }),
    /simulation did not pass/
  );
  await assert.rejects(
    () =>
      signAndBroadcastWoctBridge({
        priv32,
        prepared: { ...prop.prepared, gas_estimated: undefined },
        expectedRecipient: recipient,
        expectedWoctRaw: '5000000'
      }),
    /gas estimation did not succeed/
  );
  await assert.rejects(
    () => signAndBroadcastWoctBridge({ priv32, prepared: prop.prepared, expectedRecipient: '', expectedWoctRaw: '5000000' }),
    /expected octra recipient is required/
  );
  await assert.rejects(
    () => signAndBroadcastWoctBridge({ priv32, prepared: prop.prepared, expectedRecipient: recipient, expectedWoctRaw: '' }),
    /expected wOCT raw amount is required/
  );
  await assert.rejects(
    () =>
      signAndBroadcastWoctBridge({
        priv32,
        prepared: { ...prop.prepared, to: '0x' + '99'.repeat(20) },
        expectedRecipient: recipient,
        expectedWoctRaw: '5000000'
      }),
    /contract address mismatch/
  );
  await assert.rejects(
    () =>
      signAndBroadcastWoctBridge({
        priv32,
        prepared: { ...prop.prepared, amount_raw: '1' },
        expectedRecipient: recipient,
        expectedWoctRaw: '5000000'
      }),
    /0 ETH value/
  );
  await assert.rejects(
    () =>
      signAndBroadcastWoctBridge({
        priv32,
        prepared: prop.prepared,
        expectedRecipient: generateWallet().address,
        expectedWoctRaw: '5000000'
      }),
    /recipient mismatch/
  );
  assert.equal(state.broadcastCount, 0);

  let signedHashSeen = '';
  state.failSend = true;
  await assert.rejects(
    () =>
      signAndBroadcastWoctBridge({
        priv32,
        prepared: prop.prepared,
        expectedRecipient: recipient,
        expectedWoctRaw: '5000000',
        onSigned: info => {
          signedHashSeen = info.tx_hash;
        }
      }),
    err => /rpc timeout/.test(err.message) && err.tx_hash === signedHashSeen && /^0x[0-9a-f]{64}$/.test(signedHashSeen)
  );
  state.failSend = false;

  state.spoofHash = '0x' + 'de'.repeat(32);
  await assert.rejects(
    () =>
      signAndBroadcastWoctBridge({ priv32, prepared: prop.prepared, expectedRecipient: recipient, expectedWoctRaw: '5000000' }),
    /mismatched ethereum transaction hash/
  );
  state.spoofHash = '';

  state.emptyHash = true;
  await assert.rejects(
    () =>
      signAndBroadcastWoctBridge({ priv32, prepared: prop.prepared, expectedRecipient: recipient, expectedWoctRaw: '5000000' }),
    err => /empty or invalid ethereum transaction hash/.test(err.message) && err.tx_hash === signedHashSeen
  );
  state.emptyHash = false;

  const sent = await signAndBroadcastWoctBridge({
    priv32,
    prepared: prop.prepared,
    expectedRecipient: recipient,
    expectedWoctRaw: '5000000'
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.tx_hash, signedHashSeen);

  assert.throws(() => buildPreCirclePrompt({ question: privHex }), /private key/);
  assert.throws(() => assertSafeOnboardingQuestion('my key is ' + privHex + ' please help'), /private key/);
  assert.throws(() => assertSafeOnboardingQuestion('keypair ' + 'ab'.repeat(64)), /private key/);
  assert.throws(() => assertSafeOnboardingQuestion('vault V2:' + 'A'.repeat(40)), /vault blob/);
  assert.throws(() => assertSafeOnboardingQuestion('key ' + Buffer.alloc(32, 7).toString('base64')), /key, vault blob/);
  assert.throws(() => assertSafeOnboardingQuestion('KEY=' + Buffer.alloc(32, 9).toString('base64')), /key, vault blob/);
  assert.throws(() => assertSafeOnboardingQuestion('seed ' + Buffer.alloc(64, 5).toString('base64')), /key, vault blob/);
  assert.throws(
    () => assertSafeOnboardingQuestion('abandon ability able about above absent absorb abstract absurd abuse access accident'),
    /seed phrase/
  );
  assert.throws(
    () => assertSafeOnboardingQuestion('Abandon Ability Able About Above Absent Absorb Abstract Absurd Abuse Access Accident.'),
    /seed phrase/
  );
  assert.throws(
    () =>
      assertSafeOnboardingQuestion(
        '1. abandon 2. ability 3. able 4. about 5. above 6. absent 7. absorb 8. abstract 9. absurd 10. abuse 11. access 12. bridge'
      ),
    /seed phrase/
  );
  assert.throws(
    () =>
      assertSafeOnboardingQuestion(
        'my seed phrase is abandon ability able about above absent absorb abstract absurd abuse access accident'
      ),
    /seed phrase/
  );
  assert.throws(
    () => assertSafeOnboardingQuestion('abandon ability able about above absent absorb abstract absurd abuse access accident?'),
    /seed phrase/
  );
  assert.throws(
    () =>
      assertSafeOnboardingQuestion(
        'please check abandon ability able about above absent absorb abstract absurd abuse access accident'
      ),
    /seed phrase/
  );
  assert.throws(
    () =>
      assertSafeOnboardingQuestion(
        'my wallet: "abandon ability able much will setup swap abstract absurd abuse access accident"'
      ),
    /seed phrase/
  );
  assert.equal(
    assertSafeOnboardingQuestion('are there any extra fees after sending funds between these two chains'),
    'are there any extra fees after sending funds between these two chains'
  );
  assert.equal(
    assertSafeOnboardingQuestion('how do i buy wOCT and bridge to OCT on mainnet?'),
    'how do i buy wOCT and bridge to OCT on mainnet?'
  );

  let spawnCapture = null;
  const prevPw = process.env.OCTRA_PASSWORD;
  const prevEthKey = process.env.ETHERSCAN_API_KEY;
  process.env.OCTRA_PASSWORD = 'super-secret-password';
  process.env.ETHERSCAN_API_KEY = 'secret-etherscan-key';
  t.after(() => {
    if (prevPw === undefined) delete process.env.OCTRA_PASSWORD;
    else process.env.OCTRA_PASSWORD = prevPw;
    if (prevEthKey === undefined) delete process.env.ETHERSCAN_API_KEY;
    else process.env.ETHERSCAN_API_KEY = prevEthKey;
  });
  const helpRes = await runPreCircleAgentHelp({
    agentId: 'claude',
    networkId: 'mainnet',
    octraAddress: recipient,
    question: 'how do i bridge wOCT?',
    spawnFn: async (bin, argv, opts) => {
      spawnCapture = {
        bin,
        argv,
        cwd: opts.cwd,
        env: opts.env,
        envKeys: Object.keys(opts.env),
        existsDuring: fs.existsSync(opts.cwd)
      };
      return { code: 0, signal: null, stdout: JSON.stringify({ result: '1. open bridge.octra.org' }), stderr: '' };
    }
  });
  assert.equal(helpRes.ok, true);
  assert.equal(helpRes.text, '1. open bridge.octra.org');
  assert.equal(spawnCapture.bin, 'claude');
  assert.ok(spawnCapture.argv.includes('--tools'));
  assert.equal(spawnCapture.argv[spawnCapture.argv.indexOf('--tools') + 1], '');
  assert.ok(spawnCapture.argv.includes('--strict-mcp-config'));
  assert.ok(spawnCapture.argv.includes('--disable-slash-commands'));
  assert.equal(spawnCapture.existsDuring, true);
  assert.equal(fs.existsSync(spawnCapture.cwd), false);
  const allowedIsolationVars = new Set(['OCTRA_SOCK', 'OCTRA_CLOUD_SOCK', 'OCTRA_HOME', 'OCTRA_CLOUD_HOME']);
  assert.equal(
    spawnCapture.envKeys.some(k => /^(?:OCTRA_|ETHERSCAN_API_KEY$)/i.test(k) && !allowedIsolationVars.has(k)),
    false
  );
  assert.ok(spawnCapture.env.OCTRA_SOCK.startsWith(spawnCapture.cwd + path.sep));
  assert.ok(spawnCapture.env.OCTRA_HOME.startsWith(spawnCapture.cwd + path.sep));

  const killedRes = await runPreCircleAgentHelp({
    agentId: 'claude',
    question: 'how do i fund?',
    spawnFn: async () => ({ code: null, signal: 'SIGKILL', stdout: '', stderr: '' })
  });
  assert.equal(killedRes.ok, false);
  assert.match(killedRes.error, /SIGKILL/);

  const errJsonRes = await runPreCircleAgentHelp({
    agentId: 'claude',
    question: 'how do i fund?',
    spawnFn: async () => ({
      code: 1,
      signal: null,
      stdout: JSON.stringify({ is_error: true, result: 'Invalid API key' }),
      stderr: ''
    })
  });
  assert.equal(errJsonRes.ok, false);
  assert.match(errJsonRes.error, /Invalid API key/);

  const partialNonzeroRes = await runPreCircleAgentHelp({
    agentId: 'codex',
    question: 'how do i fund?',
    spawnFn: async () => ({ code: 1, signal: null, stdout: 'partial output', stderr: '' })
  });
  assert.equal(partialNonzeroRes.ok, false);

  const bInline = generateEpochBundle();
  const inlinePlain = JSON.stringify({ body: 'a'.repeat(17000) });
  const inlineCt = encryptJsonE2E3(bInline.encKey, 1, JSON.parse(inlinePlain), recordAad(recipient, 1, 'ctx'));
  assert.ok(inlineCt.length <= 24000, `17000-byte JSON should stay within MAX_INLINE_CIPHERTEXT (24000), got ${inlineCt.length}`);
  const largeCt = encryptJsonE2E3(bInline.encKey, 1, { body: 'b'.repeat(18100) }, recordAad(recipient, 1, 'ctx'));
  assert.ok(largeCt.length <= 24576, `18100-byte JSON must fit 24576 WASM cap, got ${largeCt.length}`);

  const { externalTerminal, holdScreen } = await import('../lib/terminal.js');
  const writes = [];
  const fakeOut = {
    write(s) {
      writes.push(String(s));
    },
    isTTY: true
  };
  const fakeIn = { isRaw: false, setRawMode() {}, pause() {}, resume() {} };
  const release = holdScreen({ stdin: fakeIn, stdout: fakeOut });
  try {
    const sigCleanup = Symbol.for('octra.signalCleanup');
    assert.ok(process.listeners('SIGTERM').some(fn => fn[sigCleanup]));
  } finally {
    release();
  }
  const origStdout = process.stdout;
  const origStdin = process.stdin;
  const extWrites = [];
  const mockOut = {
    write(s) {
      extWrites.push(String(s));
    },
    isTTY: true
  };
  const mockIn = { isRaw: false, setRawMode() {}, pause() {}, resume() {} };
  Object.defineProperty(process, 'stdout', { value: mockOut, configurable: true });
  Object.defineProperty(process, 'stdin', { value: mockIn, configurable: true });
  const rel2 = holdScreen({ stdin: mockIn, stdout: mockOut });
  try {
    extWrites.length = 0;
    await externalTerminal(async () => {
      assert.ok(extWrites.join('').includes('\x1b[?1049l'), 'externalTerminal must leave alt screen before child runs');
      extWrites.length = 0;
    });
    assert.ok(extWrites.join('').includes('\x1b[?1049h'), 'externalTerminal must re-enter alt screen after child exits');
  } finally {
    rel2();
    Object.defineProperty(process, 'stdout', { value: origStdout, configurable: true });
    Object.defineProperty(process, 'stdin', { value: origStdin, configurable: true });
  }

  const privWallet = generateWallet();
  const privClient = AgentCloudClient.fromSessionState({
    rpcUrl: 'https://offline.invalid',
    network: 'mainnet',
    circleId: privWallet.address,
    ownerAddress: privWallet.address,
    wallet: privWallet,
    keyEpoch: 1,
    keysByEpoch: { 1: bInline.encKey.toString('base64') },
    slotKey: bInline.slotKey.toString('base64'),
    privacyError: 'circle info timeout'
  });
  assert.equal(privClient.exportSessionState().privacyError, 'circle info timeout');
  t.mock.method(privClient.rpc, 'circleInfo', async () => {
    throw new Error('circle info timeout');
  });
  t.mock.method(privClient.rpc, 'viewJson', async () => ({
    initialized: true,
    owner: privWallet.address,
    version: 'octracloud-wasm/1.3',
    key_epoch: 1,
    salt: 'abcd',
    enc_meta: ''
  }));
  t.mock.method(privClient.signer, 'balance', async () => ({ balance: '1.0' }));
  t.mock.method(privClient, 'getEncryptedBalance', async () => ({ status: 'unavailable' }));
  const st = await privClient.getStatus();
  assert.equal(st.privacy_error, 'circle info timeout');
  t.mock.method(privClient, 'listAllMembers', async () => ({
    total: 1,
    members: [{ addr: privWallet.address, allowed: true, enc_pubkey: '' }]
  }));
  await assert.rejects(
    () => privClient.rotateKeyEpoch({ password: 'strong-password-1234' }),
    /missing encrypted workspace metadata/
  );
});

test('cachedMeta evicts expired metadata and records get_meta failures without returning stale privacy', async () => {
  const { RpcError } = await import('../lib/errors.js');
  const rpc = new Rpc('https://offline.invalid', 'devnet');
  const circleId = generateWallet().address;
  const stale = { initialized: true, privacy_class: 'public', owner: 'stale-owner' };
  rpc._metaCache.set(circleId, { ts: Date.now() - 15001, val: stale });
  rpc.metaErrors.set(circleId, 'old failure');
  let reads = 0;
  rpc.viewJson = async () => {
    reads++;
    throw new Error('get_meta transport outage');
  };
  await assert.rejects(
    () => rpc.cachedMeta(circleId),
    err => {
      assert.ok(err instanceof RpcError);
      assert.match(err.message, /get_meta.*transport outage/);
      return true;
    }
  );
  assert.equal(reads, 1);
  assert.equal(rpc._metaCache.has(circleId), false);
  assert.match(rpc.metaErrors.get(circleId), /transport outage/);
  rpc.viewJson = async () => ({ initialized: true, privacy_class: 'scoped', owner: 'fresh-owner' });
  const fresh = await rpc.cachedMeta(circleId);
  assert.notEqual(fresh, stale);
  assert.equal(fresh.privacy_class, 'scoped');
  assert.equal(fresh.owner, 'fresh-owner');
  assert.equal(rpc.metaErrors.has(circleId), false);
});

test('verifyRecoveryRestore rejects identity mismatches and never falls back to stale privacy_class', async () => {
  const { buildRecoveryRecord, verifyRecoveryRestore } = await import('../lib/recovery.js');
  const owner = generateWallet();
  const other = generateWallet();
  const password = 'recovery-test-password-123';
  const vaultV2 = createVaultV2(owner, password, { logN: 14 });
  const recovery = buildRecoveryRecord({
    network: 'devnet',
    circleId: owner.address,
    owner: owner.address,
    handle: 'owner',
    privacyClass: 'public',
    vaultV2
  });
  const fakeClient = () => ({
    circleId: owner.address,
    signer: { address: owner.address },
    handle: 'owner',
    keyEpoch: 1,
    privacyClass: 'public',
    privacyError: 'circle info timeout',
    async getStatus() {
      return { privacy_class: 'public', meta: { owner: owner.address, key_epoch: 1 }, info: { name: 'Recovered workspace' } };
    }
  });
  const restored = await verifyRecoveryRestore({ recovery, password, unlockFn: async () => fakeClient() });
  assert.equal(restored.privacy_class, '');
  assert.equal(restored.privacy_error, 'circle info timeout');
  await assert.rejects(
    verifyRecoveryRestore({ recovery, password, expectedCircleId: other.address, unlockFn: async () => fakeClient() }),
    /expected circle/
  );
  await assert.rejects(
    verifyRecoveryRestore({ recovery, password, expectedOwner: other.address, unlockFn: async () => fakeClient() }),
    /expected wallet/
  );
  const wrongVaultOwner = buildRecoveryRecord({
    network: 'devnet',
    circleId: owner.address,
    owner: other.address,
    privacyClass: 'public',
    vaultV2
  });
  await assert.rejects(
    verifyRecoveryRestore({ recovery: wrongVaultOwner, password, unlockFn: async () => fakeClient() }),
    /vault does not match expected owner/
  );
  await assert.rejects(
    verifyRecoveryRestore({ recovery, password, unlockFn: async () => ({ ...fakeClient(), circleId: other.address }) }),
    /restored circle does not match recovery file/
  );
});

test('onboarding rejects Solana and Bitcoin private keys, xprv secrets, and labeled 64-byte keys', async () => {
  const { b58Encode } = await import('../lib/crypto.js');
  const { assertSafeOnboardingQuestion } = await import('../lib/onboarding.js');
  const parsed = parseSolanaSecret(crypto.randomBytes(32).toString('hex'));
  try {
    const questions = [
      'solana private key ' + b58Encode(parsed.keypair64),
      'btc wif ' + 'L' + '1'.repeat(51),
      'extended key ' + 'xprv' + 'A'.repeat(107),
      'private key: ' + Buffer.alloc(64, 7).toString('base64')
    ];
    for (const question of questions) {
      assert.throws(() => assertSafeOnboardingQuestion(question), /key|secret/);
    }
  } finally {
    parsed.seed32.fill(0);
    parsed.keypair64.fill(0);
  }
});

test('wizard bridge menu and direct review refuse devnet and custom networks', async () => {
  const { BridgeError } = await import('../lib/errors.js');
  const { reviewBridge, waitForFunding } = await import('../lib/wizard-funding.js');
  const { resolveNetwork } = await import('../lib/networks.js');
  for (const id of ['devnet', 'custom']) {
    await assert.rejects(
      () => reviewBridge({ net: { id } }),
      err => {
        assert.ok(err instanceof BridgeError);
        assert.match(err.message, /requires mainnet/);
        return true;
      }
    );
    const net = resolveNetwork({ network: id, rpcUrl: id === 'custom' ? 'https://offline.invalid' : '' });
    const ctx = {
      net,
      rpc: {
        async call() {
          return { result: { balance_raw: '0' } };
        }
      },
      interactive: true,
      sessionEvm: { record: null },
      menu: async () => 'bridge',
      run: async (_label, fn) => fn(),
      say() {},
      version: '0.8.0',
      step: (_index, title) => title,
      help: async () => {}
    };
    await assert.rejects(
      () => waitForFunding(ctx, generateWallet().address, 2000000n),
      id === 'custom' ? /select mainnet or devnet explicitly/ : /bridge requires mainnet/
    );
  }
});
