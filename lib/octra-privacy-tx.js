import crypto from 'node:crypto';
import { ensure, sha256Hex, useAndWipe } from './crypto-kdf.js';
import { AuthError, CryptoError, errorMessage, OctraError, ProtocolError, RpcError, ValidationError } from './errors.js';
import { formatOctRaw, parseOctRaw } from './networks.js';
import { fetchOctraEncryptedBalance, getPvacEngine, requireResult, rpcReader } from './octra-privacy.js';
import {
  assertExactStringFields,
  assertTxOk,
  isMainnetRpc,
  parseProofPolicy,
  planKeySwitchMode,
  readProofPolicy,
  readPvacMigrationStatus
} from './octra-privacy-policy.js';
import { executeClaim as runClaim, executeStealth as runStealth } from './octra-privacy-stealth.js';
import { checkSigningNetwork } from './rpc-signer.js';
export { assertTxOk, parseProofPolicy, readProofPolicy, readPvacMigrationStatus };
export const PVAC_PROOF_KIND = Object.freeze({ AMOUNT: 0, REFRESH: 1, RANGE: 2, HISTORY: 3 });
export const PRIVACY_OPS = Object.freeze(['encrypt', 'decrypt', 'stealth', 'claim', 'key_switch']);
const [SPEND_REFRESH_LAYERS, DEPOSIT_MAX_LAYERS] = [4, 4];
const randHex32 = () => useAndWipe(crypto.randomBytes(32), b => b.toString('hex'));
function checkAborted(signal) {
  if (signal?.aborted) throw new OctraError('ERR_CANCELLED', 'cancelled');
}
function requireEngine(pvacEngine = null) {
  const engine = pvacEngine ?? getPvacEngine();
  ensure(engine, 'native PVAC-HFHE WASM engine is unavailable in this runtime', CryptoError);
  return engine;
}
function parsePositiveOctRaw(amount) {
  const raw = BigInt(parseOctRaw(amount, false));
  ensure(raw > 0n && raw <= 1000000000000000n, 'enter a positive OCT amount within PVAC limits');
  return raw;
}
async function assertProofPolicyUnchanged(rpc, address, preparedRule) {
  const current = await readProofPolicy(rpc, address);
  ensure(current === preparedRule, 'network proof policy changed before broadcast. retry the action.', RpcError);
}
async function assertSigningReady(rpc, signer, prepared = null) {
  if (prepared?.from) ensure(prepared.from === signer.address, 'prepared privacy action address mismatch', AuthError);
  const curChain = rpc?.network === 'devnet' ? 'octra-devnet' : rpc?.network === 'mainnet' ? 'octra' : '';
  if (prepared?.chain && curChain)
    ensure(
      prepared.chain === curChain,
      `prepared privacy action chain (${prepared.chain}) does not match ${curChain}`,
      AuthError
    );
  if (rpc?.network === 'custom') ensure(false, 'select mainnet or devnet explicitly before signing on a custom RPC');
  if (typeof rpc?.runtimeVersion === 'function' && rpc.network) checkSigningNetwork(await rpc.runtimeVersion(true), rpc.network);
}
async function readRemotePvacPubkey(rpc, address) {
  const { pvac_pubkey: pk } = requireResult(await rpcReader(rpc)('octra_pvacPubkey', [address]), 'octra_pvacPubkey');
  ensure(pk === null || pk === undefined || typeof pk === 'string', 'invalid octra_pvacPubkey reply', RpcError);
  return typeof pk === 'string' ? pk : '';
}
export async function checkPvacRegistration(rpc, engine, signer, opts) {
  const [local, remote] = await Promise.all([
    engine.derivePubkey(signer.privB64, opts),
    readRemotePvacPubkey(rpc, signer.address)
  ]);
  if (!remote) return { registered: false, current: false, compatible: false, local, remote: '' };
  if (remote === local.pubkey_b64) return { registered: true, current: true, compatible: true, local, remote };
  const check = await engine.inspectKey(signer.privB64, remote, opts);
  return { registered: true, current: false, compatible: Boolean(check.compatible), check, local, remote };
}
async function loadEncryptedState(rpc, engine, signer) {
  const { address, privB64: privateKeyB64, pubB64: publicKeyB64 } = signer;
  const enc = await fetchOctraEncryptedBalance({ rpc, address, privateKeyB64, publicKeyB64, pvacEngine: engine });
  ensure(enc.ok, enc.error || 'cannot read encrypted balance', RpcError);
  return enc;
}
const proveReq = (privB64, cipher, amountRaw, blindingHex, kind, rule, remotePubkeyB64 = '', useStoredKey = false) => ({
  privB64,
  cipher,
  amountRaw: String(amountRaw),
  blindingHex,
  kind,
  rule,
  remotePubkeyB64,
  useStoredKey
});
const txSummary = (op, raw, res, extra = {}) => ({
  ok: true,
  op,
  ...(raw !== null && { amount: formatOctRaw(raw), amount_raw: String(raw), unit: 'OCT' }),
  wallet: 'octra',
  tx_hash: res.tx_hash,
  epoch: res.epoch,
  ou: res.ou,
  ...extra
});
export async function executeKeySwitch({ rpc, signer, pvacEngine = null, refresh = false, onStatus, onSigned, signal = null }) {
  const [engine, { address, privB64 }, callOpts] = [requireEngine(pvacEngine), signer, signal ? { signal } : undefined];
  checkAborted(signal);
  onStatus?.('reading network proof policy');
  const [mig, isMainnet, reg, enc, katRes] = await Promise.all([
    readPvacMigrationStatus(rpc, address),
    isMainnetRpc(rpc),
    checkPvacRegistration(rpc, engine, signer, callOpts),
    loadEncryptedState(rpc, engine, signer),
    engine.kat(callOpts)
  ]);
  const { rule } = mig;
  checkAborted(signal);
  const locked = Boolean(enc.cipher_present && enc.cipher && enc.cipher !== '0');
  const { msg, expectedKeys } = planKeySwitchMode(mig, isMainnet, reg, locked);
  const encData = { new_pubkey: reg.local.pubkey_b64, aes_kat: katRes.kat };
  const tasks = [];
  if (locked) {
    ensure(refresh || !reg.current, 'PVAC key is already current and encrypted balance does not need refresh');
    ensure(enc.status === 'decrypted' && enc.encrypted_balance_raw !== null, 'cannot decrypt encrypted balance', CryptoError);
    ensure(enc.has_key_proof, 'legacy encrypted balance requires ciphertext migration in octra_wallet', ProtocolError);
    ensure(reg.remote, 'registered PVAC key is unavailable for balance refresh', ProtocolError);
    const balRaw = enc.encrypted_balance_raw;
    onStatus?.('encrypting refreshed PVAC balance');
    const [newCt, blindHex] = [
      await engine.encryptCipher({ privB64, amountRaw: balRaw, seedHex: randHex32() }, callOpts),
      randHex32()
    ];
    const { commitment_b64 } = await engine.pedersenCommit(balRaw, blindHex, callOpts);
    tasks.push(
      proveReq(privB64, enc.cipher, balRaw, blindHex, PVAC_PROOF_KIND.REFRESH, rule, reg.remote, true),
      proveReq(privB64, newCt.cipher_str, balRaw, blindHex, PVAC_PROOF_KIND.AMOUNT, rule)
    );
    const migData = {
      new_cipher: newCt.cipher_str,
      amount_commitment: commitment_b64,
      source_cipher_hash: sha256Hex(enc.cipher)
    };
    Object.assign(encData, migData);
  }
  if ((rule & 2) !== 0) {
    onStatus?.('building PVAC key ownership proof');
    const ownerCt = await engine.encryptCipher({ privB64, amountRaw: '0', seedHex: randHex32() }, callOpts);
    const ownerBlind = crypto.createHash('sha256').update('octra:pvac:key_owner\0', 'utf8').update(address, 'utf8').digest('hex');
    encData.owner_cipher = ownerCt.cipher_str;
    tasks.push(proveReq(privB64, ownerCt.cipher_str, '0', ownerBlind, PVAC_PROOF_KIND.AMOUNT, rule));
  }
  if (tasks.length) {
    onStatus?.(`generating ${tasks.length} PVAC proof${tasks.length > 1 ? 's' : ''} (parallel)`);
    const proofs = await engine.proveMany(tasks, callOpts);
    let idx = 0;
    if (locked) {
      encData.old_zero_proof = proofs[idx++].proof_str;
      encData.new_zero_proof = proofs[idx++].proof_str;
      const latest = await loadEncryptedState(rpc, engine, signer);
      ensure(sha256Hex(latest.cipher || '') === encData.source_cipher_hash, 'encrypted balance changed. retry.', RpcError);
    }
    if ((rule & 2) !== 0) encData.owner_proof = proofs[idx].proof_str;
  }
  if (expectedKeys) assertExactStringFields(encData, expectedKeys, msg);
  checkAborted(signal);
  onStatus?.('submitting PVAC key_switch transaction');
  const latestMig = await readPvacMigrationStatus(rpc, address);
  ensure(latestMig.rule === rule, 'network proof policy changed before broadcast. retry the action.', RpcError);
  const latestPlan = planKeySwitchMode(latestMig, isMainnet, reg, locked);
  ensure(latestPlan.msg === msg, 'network key_switch admission changed before broadcast. retry the action.', RpcError);
  checkAborted(signal);
  const signedCb = info => onSigned?.({ ...info, subOp: 'key_switch' });
  const submit = signer.submit(address, '0', 5000, 'key_switch', JSON.stringify(encData), msg, null, false, null, signedCb);
  const res = assertTxOk(await submit, 'key_switch');
  onSigned?.({ tx_hash: res.tx_hash, subOp: 'key_switch', confirmed: true });
  return txSummary('key_switch', null, res, { refreshed: locked });
}
async function ensureKeyReady({ rpc, signer, engine, enc, isDeposit, onStatus, onSigned, signal = null }) {
  const callOpts = signal ? { signal } : undefined;
  const reg = await checkPvacRegistration(rpc, engine, signer, callOpts);
  if (!reg.registered) {
    ensure(!enc.cipher_present, 'encrypted balance exists without a registered PVAC key. run key_switch.', ProtocolError);
    onStatus?.('registering PVAC key onchain (first-time setup)');
    const ks = await executeKeySwitch({ rpc, signer, pvacEngine: engine, refresh: false, onStatus, onSigned, signal });
    const refreshedEnc = await loadEncryptedState(rpc, engine, signer);
    return { remotePubkey: reg.local.pubkey_b64, keySwitchTx: ks.tx_hash, refreshedEnc };
  }
  ensure(reg.current || reg.check?.extends_local, 'registered PVAC key does not match this wallet', ProtocolError);
  const layers = Number(enc.base_layers || 0);
  if (enc.cipher_present && (isDeposit ? layers > DEPOSIT_MAX_LAYERS : layers >= SPEND_REFRESH_LAYERS)) {
    onStatus?.('refreshing encrypted balance layers before transaction');
    const ks = await executeKeySwitch({ rpc, signer, pvacEngine: engine, refresh: true, onStatus, onSigned, signal });
    const refreshedEnc = await loadEncryptedState(rpc, engine, signer);
    return { remotePubkey: reg.local.pubkey_b64, keySwitchTx: ks.tx_hash, refreshedEnc };
  }
  return { remotePubkey: reg.current ? '' : reg.remote, keySwitchTx: null, refreshedEnc: enc };
}
function attachKeySwitch(err, keySwitchTx) {
  if (keySwitchTx && err && typeof err === 'object' && !err.key_switch_tx) err.key_switch_tx = keySwitchTx;
  return err;
}
async function submitShieldTx({ rpc, signer, op, raw, rule, encData, keySwitchTx, onStatus, onSigned, signal }) {
  checkAborted(signal);
  await assertProofPolicyUnchanged(rpc, signer.address, rule);
  checkAborted(signal);
  onStatus?.(`submitting ${op} transaction`);
  const signedCb = info => onSigned?.({ ...info, subOp: op });
  const body = JSON.stringify(encData);
  const res = assertTxOk(
    await signer.submit(signer.address, raw.toString(), 5000, op, body, null, null, false, null, signedCb),
    op
  );
  return txSummary(op, raw, res, keySwitchTx ? { key_switch_tx: keySwitchTx } : {});
}
export async function executeEncrypt({ rpc, signer, pvacEngine = null, amount, onStatus, onSigned, signal = null }) {
  const [engine, raw, { address, privB64 }, callOpts] = [
    requireEngine(pvacEngine),
    parsePositiveOctRaw(amount),
    signer,
    signal ? { signal } : undefined
  ];
  checkAborted(signal);
  onStatus?.('checking balance and PVAC registration');
  const [rule, pubBal, enc0] = await Promise.all([
    readProofPolicy(rpc, address),
    signer.balance(),
    loadEncryptedState(rpc, engine, signer)
  ]);
  const haveRaw = BigInt(parseOctRaw(pubBal.balance || '0', false));
  ensure(haveRaw > raw, `insufficient public balance: have ${pubBal.balance} OCT, need ${formatOctRaw(raw)} OCT + fee`);
  const { remotePubkey, keySwitchTx } = await ensureKeyReady({
    rpc,
    signer,
    engine,
    enc: enc0,
    isDeposit: true,
    onStatus,
    onSigned,
    signal
  });
  try {
    checkAborted(signal);
    onStatus?.('encrypting OCT with PVAC-HFHE');
    const encReq = { privB64, amountRaw: raw.toString(), seedHex: randHex32(), remotePubkeyB64: remotePubkey };
    const [ct, blindHex] = [await engine.encryptCipher(encReq, callOpts), randHex32()];
    onStatus?.('generating PVAC zero-knowledge proof (~22s)');
    const zp = await engine.proveAmount(
      proveReq(privB64, ct.cipher_str, raw, blindHex, PVAC_PROOF_KIND.AMOUNT, rule, remotePubkey),
      callOpts
    );
    const encData = {
      cipher: ct.cipher_str,
      amount_commitment: zp.commitment_b64,
      zero_proof: zp.proof_str,
      blinding: Buffer.from(blindHex, 'hex').toString('base64')
    };
    return await submitShieldTx({ rpc, signer, op: 'encrypt', raw, rule, encData, keySwitchTx, onStatus, onSigned, signal });
  } catch (err) {
    throw attachKeySwitch(err, keySwitchTx);
  }
}
export async function executeDecrypt({ rpc, signer, pvacEngine = null, amount, onStatus, onSigned, signal = null }) {
  const [engine, raw, { address, privB64 }, callOpts] = [
    requireEngine(pvacEngine),
    parsePositiveOctRaw(amount),
    signer,
    signal ? { signal } : undefined
  ];
  checkAborted(signal);
  onStatus?.('decrypting current PVAC balance');
  const [rule, enc0] = await Promise.all([readProofPolicy(rpc, address), loadEncryptedState(rpc, engine, signer)]);
  ensure(enc0.cipher_present && enc0.status === 'decrypted', 'no decrypted encrypted balance available');
  ensure(
    enc0.encrypted_balance_raw !== null && BigInt(enc0.encrypted_balance_raw) >= raw,
    `insufficient encrypted balance: have ${formatOctRaw(BigInt(enc0.encrypted_balance_raw ?? 0))} OCT, need ${formatOctRaw(raw)} OCT`
  );
  const {
    remotePubkey,
    keySwitchTx,
    refreshedEnc: enc
  } = await ensureKeyReady({ rpc, signer, engine, enc: enc0, isDeposit: false, onStatus, onSigned, signal });
  try {
    ensure(
      enc.cipher_present && enc.status === 'decrypted' && enc.encrypted_balance_raw !== null,
      'no decrypted encrypted balance available after refresh',
      CryptoError
    );
    const balRaw = BigInt(enc.encrypted_balance_raw);
    ensure(balRaw >= raw, `insufficient encrypted balance: have ${formatOctRaw(balRaw)} OCT, need ${formatOctRaw(raw)} OCT`);
    checkAborted(signal);
    onStatus?.('computing homomorphic balance subtraction');
    const encReq = { privB64, amountRaw: raw.toString(), seedHex: randHex32(), remotePubkeyB64: remotePubkey };
    const ct = await engine.encryptCipher(encReq, callOpts);
    const subArgs = { privB64, currentCipher: enc.cipher, deltaCipher: ct.cipher_str, remotePubkeyB64: remotePubkey };
    const [newBalCt, blindHex, balBlindHex] = [await engine.subtractCipher(subArgs, callOpts), randHex32(), randHex32()];
    onStatus?.('generating 2 PVAC proofs in parallel (~24s)');
    const tasks = [
      proveReq(privB64, ct.cipher_str, raw, blindHex, PVAC_PROOF_KIND.AMOUNT, rule, remotePubkey),
      proveReq(privB64, newBalCt.cipher_str, balRaw - raw, balBlindHex, PVAC_PROOF_KIND.RANGE, rule, remotePubkey)
    ];
    const [zp, rpBal] = await engine.proveMany(tasks, callOpts);
    const encData = {
      cipher: ct.cipher_str,
      amount_commitment: zp.commitment_b64,
      zero_proof: zp.proof_str,
      blinding: Buffer.from(blindHex, 'hex').toString('base64'),
      range_proof_balance: rpBal.proof_str
    };
    return await submitShieldTx({ rpc, signer, op: 'decrypt', raw, rule, encData, keySwitchTx, onStatus, onSigned, signal });
  } catch (err) {
    throw attachKeySwitch(err, keySwitchTx);
  }
}
const STEALTH_CTX = {
  checkAborted,
  requireEngine,
  parsePositiveOctRaw,
  readProofPolicy,
  loadEncryptedState,
  ensureKeyReady,
  assertProofPolicyUnchanged,
  assertTxOk,
  attachKeySwitch,
  proveReq,
  txSummary,
  PVAC_PROOF_KIND
};
export const executeStealth = opts => runStealth(STEALTH_CTX, opts);
export const executeClaim = opts => runClaim(STEALTH_CTX, opts);
export async function preparePrivacyAction(opts) {
  const { client, op, amount = '', to = '', outputId = 0, fromEpoch = 0, refresh = false } = opts;
  const { includeEncrypted = true, pvacEngine = null } = opts;
  ensure(PRIVACY_OPS.includes(op), `unsupported privacy operation "${op}"`);
  ensure(client?.signer, 'primary octra signer required for privacy operations', AuthError);
  if (client.network === 'custom') ensure(false, 'select mainnet or devnet explicitly before signing on a custom RPC');
  if (op !== 'stealth' && String(to || '').trim()) ensure(false, `recipient is not valid for ${op}`);
  if (op !== 'claim' && (Number(outputId) || Number(fromEpoch))) ensure(false, `claim filter options are not valid for ${op}`);
  if (op !== 'key_switch' && refresh) ensure(false, 'refresh is only valid for key_switch');
  const [parsedOutId, parsedEpoch] = [
    op === 'claim' && outputId ? Number(outputId) : 0,
    op === 'claim' && fromEpoch ? Number(fromEpoch) : 0
  ];
  if (parsedOutId) ensure(Number.isSafeInteger(parsedOutId) && parsedOutId > 0, 'output_id must be a positive integer');
  if (parsedEpoch) ensure(Number.isSafeInteger(parsedEpoch) && parsedEpoch >= 0, 'from_epoch must be a non-negative integer');
  const [engine, { rpc, signer }, primary] = [requireEngine(pvacEngine), client, client.primaryOctraWalletMeta()];
  await assertSigningReady(rpc, signer);
  let [resolvedTo, recipientResolved] = ['', ''];
  if (op === 'stealth') {
    ensure(String(to || '').trim(), 'recipient address, wallet, or member handle required for stealth transfer');
    const found = await client.resolveRecipientAddress(to, 'octra');
    resolvedTo = found.address;
    if (found.resolved_from !== 'address') recipientResolved = `${to} -> ${resolvedTo} (${found.resolved_from})`;
  }
  const raw = ['encrypt', 'decrypt', 'stealth'].includes(op) ? parsePositiveOctRaw(amount) : null;
  const [bal, enc, feeQuote] = await Promise.all([
    signer.balance().catch(err => ({ balance: null, error: errorMessage(err) })),
    includeEncrypted
      ? loadEncryptedState(rpc, engine, signer).catch(err => ({ ok: false, status: 'unavailable', error: errorMessage(err) }))
      : Promise.resolve({ ok: false, status: 'owner_only', owner_only: true }),
    rpc.resolveFee(op, op === 'claim' ? 3000 : 5000).catch(err => ({ error: errorMessage(err) }))
  ]);
  const estimated_fee = typeof feeQuote === 'string' ? `~${formatOctRaw(feeQuote)} OCT (${feeQuote} OU)` : 'unavailable';
  const hasEnc = enc.encrypted_balance !== null && enc.encrypted_balance !== undefined;
  const encText = enc.owner_only ? 'owner_only' : hasEnc ? enc.encrypted_balance + ' OCT' : enc.status;
  const keyReady = enc.has_pvac_pubkey ? 'registered' : 'will register automatically (key_switch)';
  const keySt = enc.owner_only ? 'checked on owner review' : !enc.ok ? 'unavailable' : keyReady;
  const extras = {
    ...(raw !== null && { amount: formatOctRaw(raw), amount_raw: raw.toString() }),
    ...(resolvedTo && { to: resolvedTo }),
    ...(recipientResolved && { recipient_resolved: recipientResolved }),
    ...(parsedOutId ? { output_id: parsedOutId } : {}),
    ...(parsedEpoch ? { from_epoch: parsedEpoch } : {}),
    ...(op === 'key_switch' && refresh ? { refresh: true } : {})
  };
  const bals = {
    public_balance: bal.balance ? bal.balance + ' OCT' : 'unavailable',
    encrypted_balance: encText,
    pvac_key_status: keySt
  };
  const head = { op, family: 'octra', chain: primary.chain, from: signer.address, unit: 'OCT', estimated_fee };
  return { wallet: primary.name, chain: primary.chain, address: signer.address, prepared: { ...head, ...extras, ...bals } };
}
export async function executePrivacyAction({ rpc, signer, prepared, pvacEngine = null, onStatus, onSigned, signal = null }) {
  checkAborted(signal);
  await assertSigningReady(rpc, signer, prepared);
  const [op, common] = [String(prepared?.op || ''), { rpc, signer, pvacEngine, onStatus, onSigned, signal }];
  if (op === 'encrypt') return executeEncrypt({ ...common, amount: prepared.amount });
  if (op === 'decrypt') return executeDecrypt({ ...common, amount: prepared.amount });
  if (op === 'stealth') return executeStealth({ ...common, to: prepared.to, amount: prepared.amount });
  if (op === 'claim') return executeClaim({ ...common, outputId: prepared.output_id || 0, fromEpoch: prepared.from_epoch || 0 });
  if (op === 'key_switch') return executeKeySwitch({ ...common, refresh: Boolean(prepared.refresh) });
  throw new ValidationError(`unsupported privacy operation: ${op}`);
}
