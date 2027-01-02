import { AGENT_IDS } from './agent-names.js';
import { assertOk, pick, signerWallet } from './client-base.js';
import { requirePassword } from './client-keys.js';
import { ClientRollover, PUBLIC_MODES } from './client-rollover.js';
import { buildModelPromptParams, runResourceCompute, validateComputeSpec } from './compute.js';
import { deriveP256FromSeed } from './crypto-e2e.js';
import { CIRCLE_RE, createVaultV2Async, ensure, generateEpochBundle, randomSaltHex } from './crypto-kdf.js';
import { wrapEpochWithPasswordAsync } from './crypto-kdf.js';
import { AuthError, CryptoError, errorMessage } from './errors.js';
import { resolveNetwork } from './networks.js';
import { fetchOctraEncryptedBalance, scanOctraStealthOutputs } from './octra-privacy.js';
import { executePrivacyAction, preparePrivacyAction } from './octra-privacy-tx.js';
import { resolvePrivacyForNetwork } from './rpc-core.js';
import { parseWasmUpgradePayload } from './rpc-signer.js';
export { CHAT_SESSION_SLOT, CHAT_SYNC_PREFIX, CONTEXT_BLOB_CHUNK_BYTES, EXPECTED_WASM_VERSION } from './client-base.js';
export { INLINE_CONTEXT_BODY_LIMIT, LOCAL_ONLY_TAG, MAX_INLINE_CONTEXT_CIPHERTEXT } from './client-base.js';
export { isChatSyncSlot, isHiddenAgentReadSlot, isLocalOnlyContext, isLocalOnlyHandoff } from './client-base.js';
export { isOutdatedCircleVersion, isReservedSystemSlot, splitUtf8ByByteBudget } from './client-base.js';
export { parsePriorityName, parseSecretKind, parseSecretPolicy, parseStatusName } from './client-base.js';
const COMPUTE_OPTIONS = ['validEpochs', 'sessionId', 'sequence', 'pollIntervalMs', 'maxPolls', 'signal', 'onStatus'];
const SEALED_MODES = { browser_mode: 'native_sealed', resource_mode: 'sealed_read' };
export class AgentCloudClient extends ClientRollover {
  static async deployNew(opts) {
    const { rpcUrl, network = '', wallet, password, privacyClass, handle = 'owner', ownerLabel = 'owner' } = opts;
    const { name = 'Private Agent Cloud', description = 'Encrypted onchain context & handoff cloud' } = opts;
    const { includeOwnerWrap = false, localVault = false, resumeState = null, onStep = null, onBeforeBroadcast = null } = opts;
    const { ownerProfile = null } = opts;
    requirePassword(password, 'workspace password must be at least 12 characters');
    const cleanHandle = typeof handle === 'string' ? handle.trim() : '';
    if (!localVault && resumeState?.steps?.vault?.status !== 'confirmed')
      ensure(/^[a-z0-9_-]{2,32}$/i.test(cleanHandle), 'workspace handle must be 2-32 letters, digits, _ or -');
    const { id: netId } = resolveNetwork({ network, rpcUrl });
    const cls = resolvePrivacyForNetwork(privacyClass, netId, { explicit: `${privacyClass ?? ''}`.trim() !== '' });
    const steps = resumeState?.steps || {};
    const done = step => steps[step]?.status === 'confirmed';
    const pending = Object.values(steps).some(step => step?.status === 'submitted');
    ensure(!pending, 'check the existing setup receipt before resuming. no transaction sent.');
    const circleId = done('deploy') ? resumeState.circle_id || steps.deploy.circle_id : '';
    const located = !done('deploy') || CIRCLE_RE.test(circleId || '');
    ensure(located, 'confirmed deployment needs its circle ID. no transaction sent.');
    const wasm = circleId ? null : parseWasmUpgradePayload(opts.wasmPayload ?? opts.wasmBytes);
    const circleModes = cls === 'public' ? PUBLIC_MODES : { privacy_class: cls, ...SEALED_MODES };
    const scope = { rpcUrl, network: netId, circleId, privacyClass: cls, circleModes };
    const client = new this({ ...scope, signer: wallet, password, handle: cleanHandle || 'owner' });
    const { signer } = client;
    const { address } = signer;
    client.ownerAddress = address;
    if (!done('init')) {
      const now = new Date().toISOString();
      const probe = new this({ ...scope, circleId: circleId || address, signer, password, handle: cleanHandle || 'owner' });
      const { encKey, raw } = generateEpochBundle();
      try {
        probe.keysByEpoch.set(1, encKey);
        const metaSize = probe._seal('meta', { name, description, created_at: now }).length;
        const baseProf = ownerProfile && typeof ownerProfile === 'object' && !Array.isArray(ownerProfile) ? ownerProfile : {};
        const profDoc = { agents: AGENT_IDS, ...baseProf, label: ownerLabel, updated_at: now };
        const profSize = probe._seal('profile', profDoc, address).length;
        ensure(metaSize <= 2048, `workspace metadata is too large (${metaSize} of 2048 bytes). shorten name or description`);
        ensure(profSize <= 2048, `owner profile is too large (${profSize} of 2048 bytes). shorten owner label`);
      } finally {
        encKey.fill(0);
        raw.fill(0);
      }
    }
    const report = async (step, status, extra) => {
      const circle = client.circleId && { circle_id: client.circleId };
      if (typeof onStep === 'function') await onStep({ step, status, ...circle, ...extra });
    };
    const run = async (step, label, send) => {
      await report(step, 'starting');
      const submitted = info => report(step, 'submitted', pick(info, info.circle_id ? ['tx_hash', 'circle_id'] : ['tx_hash']));
      const before = onBeforeBroadcast && (info => onBeforeBroadcast({ step, ...info }));
      const res = assertOk(await send(submitted, before), label);
      client.circleId ||= res.circle_id;
      try {
        await report(step, 'confirmed', { tx_hash: res.tx_hash });
      } catch (err) {
        const reason = errorMessage(err);
        const note = ` (tx_hash: ${res.tx_hash}, circle_id: ${client.circleId})`;
        if (err && typeof err === 'object') {
          err.tx_hash = res.tx_hash;
          err.circle_id = client.circleId;
          err.journal_error = reason;
          err.state = 'confirmed';
          if (typeof err.message === 'string' && !err.message.includes(res.tx_hash)) err.message += note;
        }
        throw err;
      }
      return res.tx_hash;
    };
    const call = (step, method, params) =>
      run(step, method, (submitted, before) =>
        signer.circleCall(client.circleId, method, params, 10000, false, submitted, {
          strictJournal: true,
          onBeforeBroadcast: before,
          circleId: client.circleId
        })
      );
    const hash = step => steps[step]?.tx_hash || '';
    const txs = { deploy: hash('deploy'), init: hash('init'), member_key: hash('member_keys'), vault: hash('vault') };
    if (wasm) {
      const deploy = (onSubmitted, before) =>
        signer.deployWasmCircle(wasm, { privacyClass: cls, onSubmitted, onBeforeBroadcast: before, strictJournal: true });
      txs.deploy = await run('deploy', 'deploy_circle', deploy);
    }
    if (cls !== 'public') client.rpc._authCircles.add(client.circleId);
    const ownerPub = includeOwnerWrap ? (await deriveP256FromSeed(signer.privB64)).pubB64 : '';
    if (done('init')) {
      await client.syncKeys(password);
      ensure(client.slotKey, 'resumed circle is initialized but missing password key wrap', CryptoError);
    } else {
      const { encKey, slotKey, raw } = generateEpochBundle();
      client.keysByEpoch.set(1, Buffer.from(encKey));
      client.slotKey = Buffer.from(slotKey);
      const salt = randomSaltHex(16);
      let pwWrap;
      try {
        pwWrap = await wrapEpochWithPasswordAsync(raw, password, client.circleId, salt, 1);
      } finally {
        raw.fill(0);
      }
      const now = new Date().toISOString();
      const meta = client._seal('meta', { name, description, created_at: now });
      const baseProf = ownerProfile && typeof ownerProfile === 'object' && !Array.isArray(ownerProfile) ? ownerProfile : {};
      const profile = client._seal('profile', { agents: AGENT_IDS, ...baseProf, label: ownerLabel, updated_at: now }, address);
      txs.init = await call('init', 'init', [meta, salt, pwWrap, '', 1, ownerPub, profile]);
    }
    if (!includeOwnerWrap) await report('member_keys', 'skipped');
    else if (!done('member_keys')) {
      const own = [{ addr: address, enc_pubkey: ownerPub }];
      const wrap = raw => client._memberWraps(own, raw, client.keyEpoch);
      const lines = await client._withEpochBundle(client._requireActiveKey(), wrap);
      txs.member_key = await call('member_keys', 'set_member_keys', [client.keyEpoch, ...lines]);
    }
    const vaultV2 = await createVaultV2Async(signerWallet(signer), password);
    if (localVault) await report('vault', 'skipped');
    else if (!done('vault')) txs.vault = await call('vault', 'register_vault', [client.handle, vaultV2]);
    const mode = { privacy_class: cls, pq_mode: includeOwnerWrap ? 'hybrid-ecdh' : 'symmetric-only' };
    const vault = { local_vault: Boolean(localVault), vault_v2: vaultV2 };
    return { client, circle_id: client.circleId, ...mode, ...vault, owner: address, handle: client.handle, txs };
  }
  async getEncryptedBalance() {
    const { address, privB64: privateKeyB64, pubB64: publicKeyB64 } = this.signer || {};
    if (!privateKeyB64 || !publicKeyB64) {
      const none = { encrypted_balance: null, cipher_present: false, has_pvac_pubkey: false };
      return { ok: false, status: 'unavailable', ...none };
    }
    const { rpc, rpcUrl } = this;
    return fetchOctraEncryptedBalance({ rpc, rpcUrl, address, privateKeyB64, publicKeyB64 });
  }
  async scanStealthOutputs({ fromEpoch = 0, beforeId = 0, limit = 100 } = {}) {
    const privateKeyB64 = this.signer?.privB64;
    ensure(privateKeyB64, 'primary signer key required to scan stealth outputs', AuthError);
    return scanOctraStealthOutputs({ rpc: this.rpc, rpcUrl: this.rpcUrl, privateKeyB64, fromEpoch, beforeId, limit });
  }
  preparePrivacyAction(opts = {}) {
    return preparePrivacyAction({ client: this, ...opts });
  }
  executePrivacyAction(prepared, { onStatus = null, onSigned = null, pvacEngine = null, signal = null } = {}) {
    ensure(this.signer, 'primary signer required for privacy operations', AuthError);
    return executePrivacyAction({ rpc: this.rpc, signer: this.signer, prepared, pvacEngine, onStatus, onSigned, signal });
  }
  prepareResourceCompute(spec) {
    return validateComputeSpec(spec);
  }
  async executeResourceCompute(spec, options = {}) {
    return runResourceCompute({
      ...pick(options, COMPUTE_OPTIONS),
      ...validateComputeSpec(spec),
      rpc: this.rpc,
      signer: this.signer
    });
  }
  async runModelPrompt(model, promptText, options = {}) {
    ensure(model && typeof model === 'object', 'no onchain compute model configured');
    const { paramsJson: _pj, params_json: _ps, ...cleanModel } = model;
    const params = buildModelPromptParams(promptText, model.params_template || '');
    return this.executeResourceCompute({ ...cleanModel, params_json: params }, options);
  }
}
